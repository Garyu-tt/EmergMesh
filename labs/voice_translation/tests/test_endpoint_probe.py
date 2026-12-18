"""Offline checks; these cannot establish that any audio device works."""
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import endpoint_probe as probe


class EndpointProbeTests(unittest.TestCase):
    def test_signal_is_deterministic_bounded_and_faded(self):
        source, control, sequence, _ = probe.make_plan()
        np.testing.assert_array_equal(source, probe.make_plan()[0])
        self.assertTrue(np.isfinite(sequence).all())
        self.assertLessEqual(np.max(np.abs(sequence)), probe.MAX_PEAK + 1e-8)
        self.assertEqual(source[0], 0)
        self.assertEqual(source[-1], 0)
        self.assertEqual(len(source), len(control))
        self.assertEqual(len(source), round(probe.SIGNAL_SECONDS * probe.RATE))

    def test_whole_signal_16k_control_removes_high_band(self):
        source, control, _, _ = probe.make_plan()
        metrics = probe.spectral_comparison(source, control)
        # Integrated high-band energy must lose at least 99%; finite resampling
        # filters have a transition band, so this is not an ideal brick wall.
        self.assertLess(metrics["high_band_8500_20000_hz_power_change_db"], -20)
        self.assertLess(abs(metrics["low_band_300_7000_hz_power_change_db"]), 0.5)

    def test_known_delayed_stereo_capture_is_aligned(self):
        source, control, sequence, portions = probe.make_plan()
        delay = 7200
        capture = np.pad(sequence, (delay, 12000))
        result, clips = probe.analyze_capture(np.column_stack((capture, capture)), source, control, sequence, portions)
        self.assertEqual(result["status"], "synthetic_loopback_verified")
        self.assertEqual(result["sample_alignment_lag_frames"], delay)
        self.assertGreater(result["normalized_correlation"], 0.999999)
        np.testing.assert_allclose(clips["pcm48"], source)

    def test_silence_cannot_pass(self):
        source, control, sequence, portions = probe.make_plan()
        result, clips = probe.analyze_capture(np.zeros((177600, 2)), source, control, sequence, portions)
        self.assertEqual(result["status"], "silent")
        self.assertEqual(clips, {})

    def test_unrelated_noise_cannot_pass(self):
        source, control, sequence, portions = probe.make_plan()
        rng = np.random.default_rng(42)
        result, _ = probe.analyze_capture(rng.normal(0, 0.002, (177600, 2)), source, control, sequence, portions)
        self.assertEqual(result["status"], "signal_unverified")

    def test_background_activity_is_reported_as_contamination(self):
        source, control, sequence, portions = probe.make_plan()
        capture = np.pad(sequence, (7200, 12000))
        capture[:5000] = 0.02
        result, _ = probe.analyze_capture(capture, source, control, sequence, portions)
        self.assertEqual(result["status"], "contaminated")

    def test_physical_and_fuzzy_selection_are_rejected(self):
        speaker = SimpleNamespace(id="exact", name="Voicemeeter test", channels=2)
        loopback = SimpleNamespace(id="exact", isloopback=True, channels=2)
        self.assertIs(probe.exact_virtual_endpoint([speaker], [loopback], "exact")[0], speaker)
        with self.assertRaises(ValueError):
            probe.exact_virtual_endpoint([speaker], [loopback], "exac")
        loopback.isloopback = False
        with self.assertRaises(ValueError):
            probe.exact_virtual_endpoint([speaker], [loopback], "exact")
        loopback.isloopback = True
        speaker.name = "Laptop Speakers"
        with self.assertRaises(ValueError):
            probe.exact_virtual_endpoint([speaker], [loopback], "exact")

    def test_invalid_audio_is_rejected(self):
        source, control, sequence, portions = probe.make_plan()
        with self.assertRaises(ValueError):
            probe.analyze_capture(np.full((177600, 2), np.nan), source, control, sequence, portions)
        with self.assertRaises(ValueError):
            probe.analyze_capture(np.zeros((10, 2)), source, control, sequence, portions)


if __name__ == "__main__":
    unittest.main()
