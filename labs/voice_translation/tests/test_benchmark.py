"""Synthetic helper tests only. These are not real audio-path acceptance."""
import io
import json
from pathlib import Path
import struct
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock
import wave

import numpy as np

from labs.voice_translation import benchmark as b
from labs.voice_translation.hardware_probe import parse_nvidia_csv


def wav_bytes(pcm: bytes, rate=48000, channels=1, width=2):
    out = io.BytesIO()
    with wave.open(out, "wb") as writer:
        writer.setnchannels(channels)
        writer.setsampwidth(width)
        writer.setframerate(rate)
        writer.writeframes(pcm)
    return out.getvalue()


class CorpusTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.wav = wav_bytes(np.zeros(4800, dtype="<i2").tobytes())
        (self.root / "audio.wav").write_bytes(self.wav)
        proof = b"Synthetic sine/silence fixture. No person's voice or identity."
        (self.root / "permission.txt").write_bytes(proof)
        self.entry = {
            "id": "fixture", "path": "audio.wav", "sha256": b.sha256(self.wav),
            "language": "uk", "direction": "uk->en", "scenario": "control",
            "reference": "", "reference_sha256": b.sha256(b""),
            "consent": {"basis": "synthetic", "file": "permission.txt",
                        "sha256": b.sha256(proof), "voice_identity_allowed": False},
        }
        self.manifest = self.root / "manifest.json"

    def tearDown(self):
        self.tmp.cleanup()

    def save(self, entries=None):
        self.manifest.write_text(json.dumps({"schema": b.SCHEMA, "samples": entries or [self.entry]}))

    def test_hashes_input_once_and_preserves_immutable_prepared_array(self):
        self.save()
        original_read = b._read_bounded
        calls = []

        def counted(path, limit):
            calls.append(path)
            return original_read(path, limit)

        with mock.patch.object(b, "_read_bounded", side_effect=counted):
            digest, samples = b.load_corpus(self.manifest)
        self.assertEqual(digest, b.sha256(self.manifest.read_bytes()))
        self.assertEqual(calls.count((self.root / "audio.wav").resolve()), 1)
        self.assertEqual(len(samples[0].audio_16k), 1600)
        self.assertFalse(samples[0].audio_16k.flags.writeable)
        self.assertEqual((self.root / "audio.wav").read_bytes(), self.wav)

    def test_changed_audio_rejected(self):
        self.save()
        (self.root / "audio.wav").write_bytes(self.wav + b"changed")
        with self.assertRaisesRegex(b.CorpusError, "audio input hash mismatch"):
            b.load_corpus(self.manifest)

    def test_changed_reference_rejected(self):
        self.entry["reference"] = "not the hashed reference"
        self.save()
        with self.assertRaisesRegex(b.CorpusError, "reference transcript hash mismatch"):
            b.load_corpus(self.manifest)

    def test_changed_consent_evidence_rejected(self):
        self.save()
        (self.root / "permission.txt").write_text("replacement")
        with self.assertRaisesRegex(b.CorpusError, "consent evidence hash mismatch"):
            b.load_corpus(self.manifest)

    def test_network_paths_traversal_and_absolute_paths_rejected(self):
        for path in ("https://example.com/audio.wav", "../audio.wav", "/etc/passwd", "C:\\audio.wav"):
            with self.subTest(path=path):
                self.entry["path"] = path
                self.save()
                with self.assertRaises(b.CorpusError):
                    b.load_corpus(self.manifest)

    def test_symlink_outside_corpus_rejected(self):
        with tempfile.TemporaryDirectory() as external:
            target = Path(external) / "audio.wav"
            target.write_bytes(self.wav)
            (self.root / "link.wav").symlink_to(target)
            self.entry["path"] = "link.wav"
            self.save()
            with self.assertRaisesRegex(b.CorpusError, "symlink escapes"):
                b.load_corpus(self.manifest)

    def test_missing_voice_consent_flag_rejected(self):
        del self.entry["consent"]["voice_identity_allowed"]
        self.save()
        with self.assertRaisesRegex(b.CorpusError, "explicit boolean"):
            b.load_corpus(self.manifest)

    def test_duplicate_wav_does_not_inflate_sample_count(self):
        second = dict(self.entry, id="duplicate")
        self.save([self.entry, second])
        with self.assertRaisesRegex(b.CorpusError, "duplicate WAV path"):
            b.load_corpus(self.manifest)

    def test_metadata_wrong_types_rejected(self):
        for field in ("language", "scenario"):
            original = self.entry[field]
            self.entry[field] = {}
            self.save()
            with self.assertRaises(b.CorpusError):
                b.load_corpus(self.manifest)
            self.entry[field] = original

    def test_bounded_file_read(self):
        with self.assertRaisesRegex(b.CorpusError, "byte limit"):
            b._read_bounded(self.root / "audio.wav", 10)


class SignalTests(unittest.TestCase):
    def test_polyphase_at_44100_preserves_duration_and_rejects_alias(self):
        for rate in (44100, 48000):
            with self.subTest(rate=rate):
                t = np.arange(rate, dtype=np.float64) / rate
                audible = np.sin(2 * np.pi * 1000 * t).astype(np.float32)
                ultrasonic = np.sin(2 * np.pi * 12000 * t).astype(np.float32)
                copy = audible.copy()
                good = b.resample_for_asr(audible, rate)
                rejected = b.resample_for_asr(ultrasonic, rate)
                self.assertEqual(len(good), 16000)
                self.assertEqual(good.dtype, np.float32)
                self.assertTrue(np.array_equal(audible, copy))
                self.assertGreater(float(np.sqrt(np.mean(good[100:-100] ** 2))), 0.69)
                self.assertLess(float(np.sqrt(np.mean(rejected[100:-100] ** 2))), 0.001)

    def test_16k_uses_a_copy(self):
        original = np.array([0.1, -0.2], dtype=np.float32)
        out = b.resample_for_asr(original, 16000)
        out[0] = 0
        self.assertNotEqual(original[0], out[0])

    def test_pcm24_sign_extension_and_stereo_mean(self):
        values = [-8388608, 8388607, 0, 0]
        pcm = b"".join((v & 0xFFFFFF).to_bytes(3, "little") for v in values)
        info, data = b.inspect_wav(wav_bytes(pcm, channels=2, width=3))
        out = b.pcm_to_mono_float(data, info)
        self.assertAlmostEqual(float(out[0]), -1 / 16777216, places=7)
        self.assertEqual(float(out[1]), 0)

    def test_pcm8_is_unsigned(self):
        info, data = b.inspect_wav(wav_bytes(bytes([0, 128, 255]), width=1))
        out = b.pcm_to_mono_float(data, info)
        np.testing.assert_allclose(out, [-1, 0, 127 / 128])

    def test_truncated_wav_rejected(self):
        data = wav_bytes(struct.pack("<hhh", 1, 2, 3))
        with self.assertRaisesRegex(b.CorpusError, "truncated"):
            b.inspect_wav(data[:-2])

    def test_duration_and_rate_bounds(self):
        with self.assertRaisesRegex(b.CorpusError, "duration"):
            b.inspect_wav(wav_bytes(b"\0\0" * 8000, rate=8000), max_seconds=0.1)
        with self.assertRaisesRegex(b.CorpusError, "sample rate"):
            b.inspect_wav(wav_bytes(b"\0\0" * 10, rate=96000))


class MeasurementTests(unittest.TestCase):
    def test_local_model_accepts_optional_preprocessor_but_requires_tokenizer(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in ("model.bin", "config.json", "tokenizer.json"):
                (root / name).write_bytes(b"inventory-only fixture; not a runnable model")
            label, resolved = b.resolve_model("fixture=" + tmp)
            self.assertEqual(label, "fixture")
            optional = next(x for x in b.model_inventory(resolved)["files"] if x["name"] == "preprocessor_config.json")
            self.assertFalse(optional["present"])
            (root / "tokenizer.json").unlink()
            with self.assertRaisesRegex(ValueError, "tokenizer.json"):
                b.resolve_model("fixture=" + tmp)

    def test_lazy_generator_is_consumed_inside_timed_stage(self):
        consumed = []

        class FakeModel:
            def transcribe(self, audio, **_):
                def generate():
                    consumed.append(True)
                    yield SimpleNamespace(text=" Привіт! ", start=0, end=0.1)
                return generate(), SimpleNamespace(language="uk", language_probability=0.9)

        sample = b.Sample({"sha256": "a" * 64, "reference": "Привіт"},
                          b.WavInfo(48000, 1, 2, 4800), np.zeros(1600, dtype=np.float32), "b" * 64)
        with mock.patch.object(b.time, "monotonic_ns", side_effect=[100, 100000100]):
            result = b.measure_transcription(FakeModel(), sample, {})
        self.assertEqual(consumed, [True])
        self.assertAlmostEqual(result["rtf_input"], 1)
        self.assertEqual(result["quality"]["wer"], 0)
        self.assertIsNone(result["end_to_end_latency_ms"])
        self.assertEqual(result["measurement_scope"], "asr_stage_only")

    def test_empty_reference_does_not_claim_perfect_wer(self):
        result = b.quality_scores("", "hallucination")
        self.assertIsNone(result["wer"])
        self.assertEqual(result["empty_reference_hypothesis_words"], 1)

    def test_wer_can_exceed_one_and_unicode_is_retained(self):
        self.assertEqual(b.quality_scores("так", "так ні ні")["wer"], 2)
        self.assertEqual(b.quality_scores("Що?", "що")["wer"], 0)

    def test_nearest_rank_p95_and_empty(self):
        self.assertEqual(b.percentile_nearest_rank(list(range(1, 101)), 95), 95)
        self.assertIsNone(b.percentile_nearest_rank([], 95))

    def test_evidence_writer_never_overwrites(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "existing.jsonl"
            path.write_text("existing")
            with self.assertRaises(FileExistsError):
                b.JsonlWriter(path)
            self.assertEqual(path.read_text(), "existing")

    def test_nvidia_samples_keep_cards_separate_and_na_unknown(self):
        devices = parse_nvidia_csv(
            "0, GPU-one, 00000000:01:00.0, GTX 1050, 550.54, 2048, 123, 40\n"
            "1, GPU-two, 00000000:02:00.0, GTX 1050, 550.54, 3072, N/A, [N/A]\n"
        )
        self.assertEqual(len(devices), 2)
        self.assertEqual(devices[0]["memory_total_mib"], 2048)
        self.assertEqual(devices[1]["memory_total_mib"], 3072)
        self.assertIsNone(devices[1]["memory_used_mib"])
        self.assertIsNone(devices[1]["utilization_gpu_percent"])


if __name__ == "__main__":
    unittest.main()
