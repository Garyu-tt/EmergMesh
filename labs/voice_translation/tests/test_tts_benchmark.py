"""Artifact and failure-path tests with explicit stubs; no model/GPU benchmarks."""
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock
import wave

from labs.voice_translation import tts_benchmark as b


ENTRY = {"id": "fixture", "language": "en", "text": "A unit-test fixture.", "prosody": {}}


class TtsArtifactTests(unittest.TestCase):
    def test_lazy_chunks_are_timed_and_written_as_one_correct_native_wav(self):
        consumed = []

        class Stub:
            streaming = "native_audio_chunks"
            def synthesize(self, *_):
                for value in (b"\1\0" * 160, b"\2\0" * 160):
                    consumed.append(True)
                    yield SimpleNamespace(pcm=value, sample_rate=16000, channels=1)

        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "fixture.wav"
            with mock.patch.object(b.time, "monotonic_ns", side_effect=[0, 1000000, 2000000, 3000000]):
                result = b.measure_tts(Stub(), ENTRY, out)
            self.assertEqual(consumed, [True, True])
            self.assertEqual(result["status"], "ok")
            self.assertEqual(result["first_native_chunk_ms"], 1)
            self.assertEqual(result["total_synthesis_ms"], 3)
            self.assertAlmostEqual(result["rtf_output"], .15)
            self.assertIsNone(result["end_to_end_latency_ms"])
            with wave.open(str(out)) as reader:
                self.assertEqual((reader.getnchannels(), reader.getsampwidth(), reader.getframerate(), reader.getnframes()),
                                 (1, 2, 16000, 320))
                self.assertEqual(reader.readframes(320), b"\1\0" * 160 + b"\2\0" * 160)
            self.assertEqual(result["artifact"]["sha256"], b.common.sha256(out.read_bytes()))

    def test_oom_after_a_chunk_is_partial_failed_audio_never_a_successful_rtf(self):
        class Stub:
            streaming = "full_utterance_then_transport_chunks"
            def synthesize(self, *_):
                yield SimpleNamespace(pcm=b"\1\0" * 160, sample_rate=16000, channels=1)
                raise MemoryError("fixture out of memory")

        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "failed.wav"
            result = b.measure_tts(Stub(), ENTRY, out)
            self.assertFalse(out.exists())
            self.assertTrue(out.with_suffix(".partial.wav").is_file())
            self.assertEqual(result["status"], "failed")
            self.assertEqual(result["error"]["classification"], "reported_out_of_memory")
            self.assertFalse(result["artifact"]["complete"])
            self.assertFalse(result["native_audio_streaming"])
            self.assertIsNone(result["rtf_output"])

    def test_empty_generation_does_not_create_a_fake_wav(self):
        class Stub:
            streaming = "full_utterance_then_transport_chunks"
            def synthesize(self, *_):
                return iter(())

        with tempfile.TemporaryDirectory() as tmp:
            result = b.measure_tts(Stub(), ENTRY, Path(tmp) / "empty.wav")
            self.assertEqual(result["status"], "failed")
            self.assertIsNone(result["artifact"])
            self.assertIsNone(result["first_native_chunk_ms"])
            self.assertEqual(list(Path(tmp).iterdir()), [])

    def test_a_mid_utterance_rate_change_is_not_silently_reinterpreted(self):
        class Stub:
            streaming = "native_audio_chunks"
            def synthesize(self, *_):
                for rate in (16000, 24000):
                    yield SimpleNamespace(pcm=b"\1\0" * 160, sample_rate=rate, channels=1)

        with tempfile.TemporaryDirectory() as tmp:
            result = b.measure_tts(Stub(), ENTRY, Path(tmp) / "format.wav")
            self.assertEqual(result["status"], "failed")
            self.assertEqual(result["artifact"]["sample_rate"], 16000)
            self.assertAlmostEqual(result["output_seconds"], .01)


class TtsInputTests(unittest.TestCase):
    def test_piper_uk_eligibility_cannot_be_faked_by_config_with_an_english_voice(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "voice.onnx").write_bytes(b"inventory-only fixture")
            (root / "voice.onnx.json").write_text(json.dumps({"language": {"code": "en_US"}}))
            (root / "config.json").write_text(json.dumps({"backend": "piper", "model_path": "voice.onnx", "language": "uk"}))
            with self.assertRaisesRegex(ValueError, "language"):
                b.load_config(root / "config.json")

    def test_fixed_texts_have_verified_license_and_text_hashes(self):
        path = Path(b.__file__).parent / "corpus" / "tts_fixed" / "manifest.json"
        _, texts = b.load_texts(path)
        self.assertEqual(len(texts), 9)
        self.assertEqual({entry["language"] for entry in texts}, {"ru", "uk", "en"})

    def test_dataset_audio_license_does_not_approve_voice_identity(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "weights").mkdir()
            prompt = b"not decoded; this test must reject approval before model loading"
            (root / "voice.wav").write_bytes(prompt)
            approval = {"basis": "licensed_dataset", "voice_identity_allowed": False,
                        "permission_ref": "dataset-text-license", "audio_sha256": b.common.sha256(prompt)}
            proof = json.dumps(approval).encode()
            (root / "approval.json").write_bytes(proof)
            config = {"backend": "cosyvoice3", "model_path": "weights", "voice_path": "voice.wav",
                      "voice_sha256": b.common.sha256(prompt), "permission_ref": "dataset-text-license",
                      "voice_approval_file": "approval.json", "voice_approval_sha256": b.common.sha256(proof)}
            (root / "config.json").write_text(json.dumps(config))
            with self.assertRaisesRegex(ValueError, "permission"):
                b.load_config(root / "config.json")

    def test_sampled_memory_peaks_remain_per_gpu_with_unknown_values_unknown(self):
        events = []
        gpu = b.GpuEvidence(lambda event, **fields: events.append((event, fields)))
        gpu.begin("fixture")
        start = gpu.phase_start + 1
        for used0, used1 in ((500, 200), (600, None)):
            gpu.sample({"sample_start_monotonic_ns": start, "available": True, "devices": [
                {"uuid": "GPU-a", "index": 0, "memory_used_mib": used0, "utilization_gpu_percent": 20},
                {"uuid": "GPU-b", "index": 1, "memory_used_mib": used1, "utilization_gpu_percent": None},
            ]})
        peaks = {entry["uuid"]: entry for entry in gpu.finish()}
        self.assertEqual(peaks["GPU-a"]["observed_max_memory_used_mib"], 600)
        self.assertEqual(peaks["GPU-b"]["observed_max_memory_used_mib"], 200)
        self.assertIsNone(peaks["GPU-b"]["observed_max_utilization_percent"])
        self.assertEqual(len(events), 2)

    def test_operator_reply_permission_is_accepted_only_with_matching_hash_and_reference(self):
        # Metadata contract fixture, not a real person's consent or a model test.
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root/'weights').mkdir()
            prompt = b'unit fixture; no speech identity'
            (root/'voice.wav').write_bytes(prompt)
            basis = 'operator_submitted_in_reply_to_voice_transfer_request'
            proof = json.dumps({'basis': basis, 'voice_identity_allowed': True,
                'audio_sha256': b.common.sha256(prompt), 'permission_ref': 'existing-task-reply',
                'scope': 'current_test_only', 'independent_human_identity_verification': False}).encode()
            (root/'approval.json').write_bytes(proof)
            config = {'backend': 'chatterbox', 'model_path': 'weights', 'voice_path': 'voice.wav',
                      'voice_sha256': b.common.sha256(prompt), 'permission_ref': 'existing-task-reply',
                      'voice_approval_file': 'approval.json', 'voice_approval_sha256': b.common.sha256(proof)}
            (root/'config.json').write_text(json.dumps(config))
            _, _, accepted = b.load_config(root/'config.json')
            self.assertEqual(accepted['basis'], basis)
            config['permission_ref'] = 'another-task'
            (root/'config.json').write_text(json.dumps(config))
            with self.assertRaisesRegex(ValueError, 'permission'):
                b.load_config(root/'config.json')


if __name__ == "__main__":
    unittest.main()
