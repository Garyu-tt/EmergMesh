"""Local format/control-flow validation only; no HTTP workers or GPU models."""
import io
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock
import wave

import numpy as np

from labs.voice_translation import benchmark_legacy_comparison as b


class LegacyPreparationTests(unittest.TestCase):
    def test_partition_covers_short_tail_without_violating_legacy_minimum(self):
        frames = int(6.1 * 16000)
        spans = b.chunk_ranges(frames, 6 * 16000, True)
        self.assertEqual(spans[0][0], 0)
        self.assertEqual(spans[-1][1], frames)
        self.assertEqual(spans[0][1], spans[1][0])
        self.assertTrue(all(4000 <= end-start <= 96000 for start, end in spans))
        self.assertEqual(sum(end-start for start, end in spans), frames)
        with self.assertRaises(ValueError):
            b.chunk_ranges(100, 96000)

    def test_real_corpus_inputs_are_identical_for_http_and_asr_and_not_falsely_scored(self):
        manifest = Path(b.__file__).parent / "corpus" / "fleurs_smoke" / "manifest.json"
        if not manifest.is_file():
            self.skipTest("licensed corpus has not been acquired locally")
        _, cases = b.prepare_cases(manifest)
        self.assertEqual(len(cases), 9)
        self.assertEqual(sum(case.sample.info.seconds for case in cases), 54)
        self.assertEqual({case.provenance["source_language"] for case in cases}, {"ru", "uk", "en"})
        for case in cases:
            with wave.open(io.BytesIO(case.wav)) as reader:
                self.assertEqual((reader.getframerate(), reader.getnchannels(), reader.getsampwidth()), (16000, 1, 2))
                pcm = reader.readframes(reader.getnframes())
            decoded = np.frombuffer(pcm, dtype="<i2").astype(np.float32)/32768
            np.testing.assert_array_equal(decoded, case.sample.audio_16k)
            self.assertFalse(case.provenance["complete_original_clip"])
            self.assertEqual(case.sample.metadata["reference"], "")
            self.assertEqual(case.provenance["input_wav_sha256"], b.common.sha256(case.wav))

    def test_complete_legacy_wav_is_saved_and_labeled_as_http_stage_not_e2e(self):
        raw = b.wav_bytes(b"\1\0" * 4000)
        sample = b.common.Sample({}, b.common.WavInfo(16000, 1, 2, 4000), np.zeros(4000), "unused")
        case = b.Case("fixture", raw, sample, {})

        class Response(io.BytesIO):
            headers = SimpleNamespace(get_content_type=lambda: "audio/wav")

        class Opener:
            def open(self, request, timeout):
                self.request = request
                return Response(raw)

        opener = Opener()
        with tempfile.TemporaryDirectory() as tmp:
            destination = Path(tmp) / "old.wav"
            with mock.patch.object(b.time, "monotonic_ns", side_effect=[0, 100000000, 110000000]):
                result = b.measure_legacy(opener, 8766, case, destination, 10)
            self.assertEqual(opener.request.full_url, "http://127.0.0.1:8766/translate")
            self.assertEqual(opener.request.data, case.wav)
            self.assertEqual(destination.read_bytes(), raw)
            self.assertEqual(result["status"], "ok")
            self.assertEqual(result["http_first_response_ms"], 100)
            self.assertAlmostEqual(result["http_stage_rtf_input"], .44)
            self.assertFalse(result["native_audio_streaming"])
            self.assertIsNone(result["server_model_compute_ms"])
            self.assertIsNone(result["end_to_end_latency_ms"])

    def test_failed_legacy_baseline_never_loads_new_gpu_model(self):
        raw = b.wav_bytes(b"\0\0" * 4000)
        sample = b.common.Sample({}, b.common.WavInfo(16000, 1, 2, 4000), np.zeros(4000), "unused")
        case = b.Case("fixture", raw, sample, {"legacy_target_language": "en", "input_wav_sha256": b.common.sha256(raw)})

        class Sampler:
            failure = None
            def __init__(self, *_): pass
            def __enter__(self): return self
            def __exit__(self, *_): pass

        fw_constructor = mock.Mock()
        with tempfile.TemporaryDirectory() as tmp:
            args = SimpleNamespace(out=str(Path(tmp)/"new"), mode="both", max_seconds=6.,
                    all_chunks=False, repetitions=1, manifest="fixture", max_cases=9,
                    gpu_interval=.25, rus_port=8766, eng_port=8767, http_timeout=10,
                    fw_model="must-not-be-opened", device_index=0)
            with mock.patch.object(b, "prepare_cases", return_value=("manifest", [case])), \
                    mock.patch.object(b, "probe_hardware", return_value={}), \
                    mock.patch.object(b, "package_versions", return_value={}), \
                    mock.patch.object(b, "GpuSampler", Sampler), \
                    mock.patch.object(b, "legacy_health", return_value={"ready": True}), \
                    mock.patch.object(b, "measure_legacy", return_value={"status": "failed", "artifact": None}), \
                    mock.patch.dict("sys.modules", {"faster_whisper": SimpleNamespace(WhisperModel=fw_constructor)}):
                self.assertEqual(b.run(args), 1)
            fw_constructor.assert_not_called()
            rows = [json.loads(line) for line in (Path(args.out)/"measurements.jsonl").read_text().splitlines()]
            self.assertEqual(rows[-1]["event"], "run_end")
            self.assertFalse(rows[-1]["completed"])


if __name__ == "__main__":
    unittest.main()
