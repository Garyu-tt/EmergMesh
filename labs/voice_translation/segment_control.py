"""Bound the client-facing description of an already prepared source segment.

The synthesis job keeps its complete text and acoustic prosody sidecar.  This
module builds only the small control event used for local source authorization
and diagnostic display.  It never mutates the preparation or truncates TTS text.
The byte bound uses aiohttp's default JSON serialization, including ASCII
escaping, because the receiver enforces the same 8 KiB protocol budget.
"""
from __future__ import annotations

import json
import math

from .audio import PCMFrame
from .protocol import DIRECTIONS, LANGUAGES, MAX_JSON, integer


TEXT_JSON_BYTES = 2048
MAX_TEXT_CHARACTERS = 10000
SCALAR_FIELDS = ("asr_ms", "mt_ms", "prosody_ms", "asr_rtf", "asr_new_audio_rtf")
ASR_FIELDS = frozenset((
    "policy", "confirmation", "context_seconds", "new_audio_seconds",
    "context_start_frame", "context_end_frame", "dropped_unconfirmed_source_frames",
    "committed_words", "source_start_frame", "source_frames", "missing_source_frames",
    "vad_ms", "asr_model_ms", "code_switch_quality_verified", "end_to_end_latency_ms",
    "total_asr_decode_count", "total_asr_model_ms", "total_vad_ms", "input_batch_jobs",
    "waiting_for_audio", "no_speech", "trailing_silence_seconds",
    "language_hypothesis_changed", "pending_words", "deferred_new_audio",
))


def _json(value):
    # Keep these defaults aligned with WebSocketResponse.send_json().  In
    # particular ensure_ascii=False would underestimate the deployed wire size.
    return json.dumps(value, ensure_ascii=True, allow_nan=False)


def _text_preview(value, maximum):
    if not isinstance(value, str) or len(value) > MAX_TEXT_CHARACTERS:
        raise ValueError("invalid prepared text")
    # Check the full preparation before truncation: JSON escapes can hide
    # isolated surrogates from the wire encoder but not the receiver.
    value.encode("utf-8")
    if len(_json(value).encode("utf-8")) <= maximum:
        return value, False
    left, right = 0, len(value)
    while left < right:
        middle = (left + right + 1) // 2
        if len(_json(value[:middle]).encode("utf-8")) <= maximum:
            left = middle
        else:
            right = middle - 1
    return value[:left], True


def _scalar(value):
    if value is None or type(value) is bool:
        return value
    if type(value) is int and -(2**63) < value < 2**63:
        return value
    if type(value) is float and math.isfinite(value) and abs(value) <= 1e12:
        return value
    raise ValueError("invalid prepared scalar diagnostic")


def build_segment_control(direction: str, epoch: int, frame: PCMFrame, prepared: dict) -> dict:
    """Return a <= MAX_JSON event; full preparation stays server-internal.

    ``source_text`` and ``translated_text`` remain compatible display fields.
    ``wire_metadata.text`` explicitly identifies a shortened preview and its
    original character count.  Acoustic arrays and unknown preparation fields
    are not copied onto the wire.  Only a finite set of scalar ASR diagnostics
    can be exposed; malformed known diagnostics fail instead of becoming NaN.
    """
    if direction not in DIRECTIONS or not isinstance(frame, PCMFrame) or not isinstance(prepared, dict):
        raise ValueError("invalid prepared segment identity")
    integer(epoch, "epoch")
    if frame.source_sample_rate != frame.sample_rate or frame.source_frame_count != frame.frames:
        raise ValueError("segment metadata requires authoritative original PCM")
    event = {
        "type": "segment", "direction": direction, "epoch": epoch,
        "source_start_frame": frame.source_start_frame,
        "source_frames": frame.frames, "source_rate": frame.sample_rate,
        "source_channels": frame.channels,
        "capture_monotonic": frame.capture_monotonic,
        "speech_onset_monotonic": frame.onset_monotonic,
    }
    metadata = {"schema": "emergmesh.segment-control.v1", "prosody_omitted": True, "text": {}}
    for key in ("source_text", "translated_text"):
        original = prepared.get(key, "")
        value, truncated = _text_preview(original, TEXT_JSON_BYTES)
        event[key] = value
        metadata["text"][key] = {"truncated": truncated, "original_characters": len(original)}
    for key in ("source_lang", "target_lang"):
        if key in prepared:
            if prepared[key] not in LANGUAGES:
                raise ValueError("invalid prepared language")
            event[key] = prepared[key]
    for key in SCALAR_FIELDS:
        if key in prepared:
            event[key] = _scalar(prepared[key])
    if "asr_rtf_scope" in prepared:
        if prepared["asr_rtf_scope"] != "retained_context_audio":
            raise ValueError("invalid ASR real-time-factor scope")
        event["asr_rtf_scope"] = prepared["asr_rtf_scope"]
    if "asr_stream" in prepared:
        diagnostics = prepared["asr_stream"]
        if not isinstance(diagnostics, dict):
            raise ValueError("invalid ASR stream diagnostics")
        summary, shortened = {}, False
        for key in sorted(ASR_FIELDS & diagnostics.keys()):
            value = diagnostics[key]
            if key in ("policy", "confirmation"):
                value, clipped = _text_preview(value, 96)
                shortened |= clipped
            else:
                value = _scalar(value)
            summary[key] = value
        event["asr_stream"] = summary
        metadata["asr_stream_fields_omitted"] = bool(diagnostics.keys() - ASR_FIELDS)
        metadata["asr_stream_strings_truncated"] = shortened
    event["wire_metadata"] = metadata
    if len(_json(event).encode("utf-8")) > MAX_JSON:
        # A future schema addition must not silently break the receiver budget.
        raise ValueError("bounded segment metadata exceeds control budget")
    return event
