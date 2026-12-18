"""Text-voice regression from the pinned Ukrainian inventory; no model loads."""
from enum import Enum
from types import SimpleNamespace
import threading
import unicodedata
import unittest

from labs.voice_translation.backends import PiperTTS, normalize_piper_text


# rhasspy/piper-voices@890beba2eedb4aa016bdea94cd4f8b0b47dfd359,
# uk/uk_UA/ukrainian_tts/medium/uk_UA-ukrainian_tts-medium.onnx.json,
# SHA256 4e96e72917ca9b94edc77d6ccfee03a73f450ba2fc1ca93c2e562bc014e5aa55.
# This is its complete 49-codepoint inventory, including NFD stress/diacritics.
UK_SYMBOLS = "_^$ !',-.:;?абвгґдеєжзиіїйклмнопрстуфхцчшщьюя\u0301\u0306\u0308—"


class PhonemeType(Enum):
    TEXT = 'text'
    ESPEAK = 'espeak'


def config(kind='text', symbols=UK_SYMBOLS):
    return SimpleNamespace(phoneme_type=kind,
                           phoneme_id_map={symbol: [index] for index, symbol in enumerate(symbols)})


class TextNormalizationTests(unittest.TestCase):
    def test_uppercase_ukrainian_letters_and_apostrophes_are_not_lost(self):
        source = "Він ЗНАЄ МІСТО. П’ять ЧАС Десять! І Ґ Є Ї Й"
        expected = unicodedata.normalize('NFD', "він знає місто. п'ять час десять! і ґ є ї й")
        actual = normalize_piper_text(source, config())
        self.assertEqual(actual, expected)
        self.assertTrue(set(actual).issubset(set(UK_SYMBOLS)))

    def test_stress_punctuation_and_canonical_diacritics_survive(self):
        source = "П’я́ть, пʼять; п‘ять? Ї́жа — йо́г!"
        expected = unicodedata.normalize('NFD', "п'я́ть, п'ять; п'ять? ї́жа — йо́г!")
        actual = normalize_piper_text(source, config(PhonemeType.TEXT))
        self.assertEqual(actual, expected)
        self.assertEqual(actual.count('\u0301'), 3)

    def test_native_mapped_uppercase_and_apostrophe_are_preserved(self):
        # A different text model may intentionally have distinct uppercase IDs.
        custom = config(symbols=UK_SYMBOLS + 'В’')
        self.assertEqual(normalize_piper_text('В’я', custom), 'В’я')

    def test_non_text_frontends_receive_exact_original_text(self):
        text = 'Hello! ВІДПОВІДЬ: П’ять 2026.'
        self.assertEqual(normalize_piper_text(text, config(PhonemeType.ESPEAK)), text)
        self.assertEqual(normalize_piper_text(text, config('pinyin')), text)

    def test_whitespace_is_mapped_only_when_space_has_an_id(self):
        self.assertEqual(normalize_piper_text('Ми\nтут\tі\u00a0там', config()), 'ми тут і там')
        with self.assertRaisesRegex(ValueError, 'U\\+000A'):
            normalize_piper_text('ми\nтут', config(symbols=UK_SYMBOLS.replace(' ', '')))

    def test_unsupported_text_is_rejected_with_codepoints_not_silent_deletion(self):
        with self.assertRaisesRegex(ValueError, 'U\\+0032, U\\+0041'):
            normalize_piper_text('A2', config())
        with self.assertRaisesRegex(ValueError, 'U\\+2026'):
            normalize_piper_text('Чекай…', config())
        with self.assertRaisesRegex(ValueError, 'inventory'):
            normalize_piper_text('ми', SimpleNamespace(phoneme_type='text', phoneme_id_map={}))


class AdapterTests(unittest.TestCase):
    def voice(self):
        calls = []

        def synthesize(text, syn_config):
            calls.append(text)
            yield SimpleNamespace(sample_width=2, sample_channels=1,
                                  audio_int16_bytes=b'\x00\x00' * 441, sample_rate=22050)

        voice = PiperTTS.__new__(PiperTTS)
        voice.voice = SimpleNamespace(config=config(), synthesize=synthesize)
        voice.languages = frozenset(('uk',))
        voice.speaker_id = 0
        voice.config_class = SimpleNamespace
        voice.lock = threading.Lock()
        return voice, calls

    def test_adapter_normalizes_before_native_synthesis_and_preserves_rate(self):
        voice, calls = self.voice()
        parts = list(voice.synthesize('П’ять.', 'uk', {}))
        self.assertEqual(calls, ["п'ять."])
        self.assertEqual(parts[0].sample_rate, 22050)
        self.assertEqual(len(parts[0].pcm), 882)

    def test_adapter_unknown_symbols_fail_before_any_native_synthesis(self):
        voice, calls = self.voice()
        with self.assertRaisesRegex(ValueError, 'unsupported codepoints'):
            list(voice.synthesize('ABC', 'uk', {}))
        self.assertEqual(calls, [])


if __name__ == '__main__':
    unittest.main()
