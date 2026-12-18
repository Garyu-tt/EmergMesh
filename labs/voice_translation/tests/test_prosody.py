import json
import unittest

import numpy as np

from labs.voice_translation.audio import PCMFrame, encode_pcm
from labs.voice_translation.prosody import extract_prosody


def packet(samples, rate=48000):
    return PCMFrame(encode_pcm(samples), rate, 1, 0, 100.0)


class ProsodyTests(unittest.TestCase):
    def test_silence_has_no_pitch_emotion_or_identity(self):
        result = extract_prosody(packet(np.zeros(24000)))
        self.assertTrue(all(p is None for p in result["f0_relative_semitones"]))
        self.assertTrue(all(e is None for e in result["energy_db_relative"]))
        self.assertEqual(result["emotion_probabilities"], {})
        self.assertIsNone(result["speaker_embedding"])
        self.assertIsNone(result["voice_consent_id"])
        self.assertIsNone(result["voiced_probability"])
        self.assertIsNone(result["speech_rate"]["words_per_second"])
        self.assertEqual(result["pause_spans_ms"], [[0.0, 500.0]])
        json.dumps(result, allow_nan=False)

    def test_unvoiced_whisper_like_noise_is_not_assigned_a_pitch(self):
        noise = np.random.default_rng(42).normal(0, 0.003, 24000)
        result = extract_prosody(packet(noise))
        self.assertTrue(all(p is None for p in result["f0_relative_semitones"]))
        self.assertEqual(result["boundary_type"], "unknown")
        self.assertIn("emotion_inference", result["unsupported"])

    def test_tonal_contour_and_energy_are_relative_measurements(self):
        t = np.arange(48000) / 48000
        amplitude = np.where(t < 0.5, 0.05, 0.2)
        result = extract_prosody(packet(amplitude * np.sin(2 * np.pi * 220 * t)))
        pitches = [p for p in result["f0_relative_semitones"] if p is not None]
        self.assertGreater(len(pitches), 40)
        self.assertLess(max(abs(p) for p in pitches), 1.0)
        energy = result["energy_db_relative"]
        self.assertAlmostEqual(float(np.median(energy[27:45])) - float(np.median(energy[2:20])),
                               12.04, delta=0.2)
        self.assertEqual(result["methods"]["voicing_confidence"],
                         "normalized_correlation_not_calibrated_probability")

    def test_pauses_and_source_punctuation_are_hints_not_emotions(self):
        tone = 0.1 * np.sin(2 * np.pi * 200 * np.arange(9600) / 48000)
        source = np.concatenate((tone, np.zeros(4800), tone))
        result = extract_prosody(packet(source), text="Ти вже тут?!")
        self.assertEqual(result["boundary_type"], "question_exclamation")
        self.assertEqual(result["boundary_basis"], "transcript_punctuation")
        self.assertEqual(result["emotion_probabilities"], {})
        self.assertTrue(any(start <= 220 and end >= 280 for start, end in result["pause_spans_ms"]))
        self.assertEqual(result["speech_rate"]["basis"], "source_transcript_and_duration")
        self.assertEqual(result["emphasis_spans"], [])
        json.dumps(result, allow_nan=False)


if __name__ == "__main__":
    unittest.main()
