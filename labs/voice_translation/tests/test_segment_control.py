"""Synthetic control-budget regressions; no model, human voice or device I/O."""
import copy
import json
import unittest

import numpy as np
from aiohttp import ClientSession, web
from aiohttp.test_utils import TestServer

from labs.voice_translation.audio import PCMFrame, encode_pcm
from labs.voice_translation.prosody import extract_prosody
from labs.voice_translation.protocol import MAX_JSON, decode_control
from labs.voice_translation.segment_control import (
    ASR_FIELDS, TEXT_JSON_BYTES, build_segment_control,
)


def source(seconds=8.):
    t = np.arange(round(seconds * 48000)) / 48000
    samples = (.07 + .03 * np.sin(2*np.pi*1.7*t)) * np.sin(2*np.pi*(170*t + 1.8*t*t))
    return PCMFrame(encode_pcm(np.column_stack((samples, samples))), 48000, 2, 0,
                    100.125, 198720, 100.145)


def preparation(frame):
    text = "Синтетична перевірка обмеженого керувального повідомлення."
    return {
        "source_text": text, "translated_text": text,
        "source_lang": "uk", "target_lang": "uk",
        "prosody": extract_prosody(frame, text=text),
        "asr_ms": 450., "mt_ms": 0., "prosody_ms": 40., "asr_rtf": .1,
        "asr_rtf_scope": "retained_context_audio", "asr_new_audio_rtf": .75,
        "asr_stream": {
            "policy": "local_agreement_2", "context_seconds": 8.,
            "new_audio_seconds": .6, "context_start_frame": frame.source_start_frame,
            "context_end_frame": frame.source_start_frame + frame.frames,
            "confirmation": "vad_endpoint", "source_frames": frame.frames,
            "committed_words": 6, "missing_source_frames": 0,
            "code_switch_quality_verified": False, "end_to_end_latency_ms": None,
        },
    }


class SegmentControlTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.frame = source()
        cls.prepared = preparation(cls.frame)

    def test_real_acoustic_arrays_exceed_legacy_budget_but_bounded_event_roundtrips(self):
        event = build_segment_control("incoming", 4, self.frame, self.prepared)
        legacy = {key: value for key, value in event.items() if key != "wire_metadata"}
        legacy.update(self.prepared)
        old_wire = json.dumps(legacy)
        self.assertGreater(len(old_wire.encode()), MAX_JSON)
        with self.assertRaisesRegex(ValueError, "oversized control"):
            decode_control(old_wire)
        new_wire = json.dumps(event)
        self.assertLessEqual(len(new_wire.encode()), MAX_JSON)
        self.assertEqual(decode_control(new_wire), event)
        for key in ("source_start_frame", "source_frames", "source_rate", "source_channels",
                    "capture_monotonic", "speech_onset_monotonic"):
            self.assertEqual(event[key], legacy[key])
        self.assertNotIn("prosody", event)
        self.assertTrue(event["wire_metadata"]["prosody_omitted"])
        self.assertEqual(event["asr_stream"], self.prepared["asr_stream"])

    def test_text_preview_has_explicit_truncation_and_keeps_complete_tts_preparation(self):
        prepared = copy.deepcopy(self.prepared)
        prepared["source_text"] = 'Україна "\n\\😀' * 500
        prepared["translated_text"] = 'Київ 😀\n' * 900
        prepared["private_internal"] = {"must_not_reach_client": list(range(10000))}
        before = copy.deepcopy(prepared)
        event = build_segment_control("incoming", 4, self.frame, prepared)
        for name in ("source_text", "translated_text"):
            preview = event[name]
            self.assertTrue(before[name].startswith(preview))
            self.assertNotEqual(before[name], preview)
            self.assertLessEqual(len(json.dumps(preview).encode()), TEXT_JSON_BYTES)
            self.assertEqual(event["wire_metadata"]["text"][name],
                             {"truncated": True, "original_characters": len(before[name])})
        self.assertNotIn("private_internal", event)
        self.assertEqual(prepared, before)
        self.assertEqual(decode_control(json.dumps(event)), event)

    def test_prepared_text_rejects_unpaired_surrogates_before_wire(self):
        for text in (chr(0xd800), chr(0xdfff), "a"*3000 + chr(0xdc00)):
            for field in ("source_text", "translated_text", "policy", "confirmation"):
                with self.subTest(field=field, length=len(text), code=ord(text[-1])):
                    prepared = dict(self.prepared)
                    if field in ("policy", "confirmation"):
                        prepared["asr_stream"] = {field: text}
                    else:
                        prepared[field] = text
                    with self.assertRaises(ValueError):
                        build_segment_control("incoming", 4, self.frame, prepared)

    def test_short_text_is_complete_and_marked_not_truncated(self):
        event = build_segment_control("outgoing", 2, self.frame, self.prepared)
        for name in ("source_text", "translated_text"):
            self.assertEqual(event[name], self.prepared[name])
            self.assertFalse(event["wire_metadata"]["text"][name]["truncated"])

    def test_all_permitted_diagnostics_and_worst_escaped_text_still_fit(self):
        prepared = copy.deepcopy(self.prepared)
        prepared["source_text"] = prepared["translated_text"] = "😀" * 10000
        diagnostics = {name: 2**63 - 1 for name in ASR_FIELDS}
        diagnostics.update(policy="p"*10000, confirmation="c"*10000,
                           secret_dense_vectors=[0.] * 10000)
        prepared["asr_stream"] = diagnostics
        event = build_segment_control("incoming", 2**32-1, self.frame, prepared)
        self.assertTrue(event["wire_metadata"]["asr_stream_fields_omitted"])
        self.assertTrue(event["wire_metadata"]["asr_stream_strings_truncated"])
        self.assertNotIn("secret_dense_vectors", event["asr_stream"])
        self.assertLessEqual(len(json.dumps(event).encode()), MAX_JSON)
        self.assertEqual(decode_control(json.dumps(event)), event)

    def test_invalid_finite_diagnostics_identity_and_text_fail_explicitly(self):
        for patch in ({"asr_ms": float("nan")}, {"asr_ms": float("inf")},
                      {"source_text": None}, {"translated_text": "a"*10001},
                      {"asr_stream": {"context_seconds": [1, 2]}},
                      {"asr_stream": {"asr_model_ms": float("nan")}}):
            with self.subTest(patch=list(patch)), self.assertRaises(ValueError):
                build_segment_control("incoming", 4, self.frame, dict(self.prepared, **patch))
        for direction, epoch in (("unknown", 4), ("incoming", True), ("incoming", -1)):
            with self.subTest(direction=direction, epoch=epoch), self.assertRaises(ValueError):
                build_segment_control(direction, epoch, self.frame, self.prepared)


class SegmentControlWebSocketTests(unittest.IsolatedAsyncioTestCase):
    async def test_real_local_websocket_uses_default_serialization_with_bounded_event(self):
        frame = source()
        prepared = preparation(frame)
        full_sidecar = copy.deepcopy(prepared["prosody"])
        event = build_segment_control("incoming", 4, frame, prepared)

        async def handler(request):
            ws = web.WebSocketResponse()
            await ws.prepare(request)
            await ws.send_json(event)  # Actual aiohttp defaults, no compact/custom dump.
            await ws.close()
            return ws

        app = web.Application()
        app.router.add_get("/v2/stream", handler)
        async with TestServer(app) as server:
            async with ClientSession() as session:
                async with session.ws_connect(server.make_url("/v2/stream")) as ws:
                    message = await ws.receive(timeout=2)
                    self.assertLessEqual(len(message.data.encode("utf-8")), MAX_JSON)
                    self.assertEqual(decode_control(message.data), event)
        self.assertEqual(prepared["prosody"], full_sidecar)


if __name__ == "__main__":
    unittest.main()
