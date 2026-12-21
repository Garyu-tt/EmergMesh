"""Versioned binary audio transport. Timestamps remain in the capture clock.

No audio, bearer, speaker embedding or transcript is logged by this module.
Each WebSocket is a fresh session; epochs and sequence numbers fence its frames.
"""
from __future__ import annotations

from dataclasses import dataclass
import json
import math
import struct

from .audio import PCMFrame

MAGIC = b"EMV2"
# magic, kind, direction, channels, rate, epoch, sequence, source span,
# first-sample timestamp, detected speech onset (both capture-side monotonic).
HEADER = struct.Struct("!4sBBHIIIQQdd")
MAX_PACKET = 65536
MAX_JSON = 8192
MAX_CONTROL_DEPTH = 64
DIRECTIONS = ("incoming", "outgoing")
LANGUAGES = ("ru", "uk", "en")


def integer(value, name, minimum=0, maximum=2**32-1):
    if type(value) is not int or not minimum <= value <= maximum:
        raise ValueError(f"invalid {name}")
    return value


@dataclass(frozen=True)
class AudioPacket:
    direction: str
    epoch: int
    frame: PCMFrame
    rendered: bool = False
    source_frames: int = 0


def encode_packet(packet: AudioPacket) -> bytes:
    if packet.direction not in DIRECTIONS:
        raise ValueError("invalid direction")
    if type(packet.rendered) is not bool:
        raise ValueError("invalid rendered flag")
    f = packet.frame
    # EMV2 has no separate source rate/count for capture PCM. Reject
    # inference copies rather than silently erasing their provenance.
    if not packet.rendered and (f.source_sample_rate != f.sample_rate
                               or f.source_frame_count != f.frames):
        raise ValueError("capture wire requires original PCM source metadata")
    integer(packet.epoch, "epoch")
    integer(f.sequence, "sequence")
    integer(f.source_start_frame, "source frame", maximum=2**63-1)
    # The decoder reconstructs PCMFrame's source count from the wire
    # payload, including rendered frames with separate source metadata.
    if f.source_start_frame + f.frames >= 2**63:
        raise ValueError("invalid wire source sample span")
    integer(packet.source_frames, "source duration", maximum=48_000*30)
    if f.source_start_frame + packet.source_frames >= 2**63:
        raise ValueError("invalid declared source span")
    if not 0 < f.duration_s <= .120001:
        raise ValueError("wire audio must be at most 120 ms")
    onset = f.speech_onset_monotonic
    data = HEADER.pack(MAGIC, int(packet.rendered), DIRECTIONS.index(packet.direction),
                       f.channels, f.sample_rate, packet.epoch, f.sequence,
                       f.source_start_frame, packet.source_frames,
                       f.capture_monotonic, -1. if onset is None else onset) + f.pcm
    if len(data) > MAX_PACKET:
        raise ValueError("oversized packet")
    return data


def decode_packet(data: bytes) -> AudioPacket:
    if not isinstance(data, bytes) or not HEADER.size < len(data) <= MAX_PACKET:
        raise ValueError("invalid packet size")
    magic, kind, direction, channels, rate, epoch, sequence, start, span, captured, onset = HEADER.unpack_from(data)
    if magic != MAGIC or kind not in (0, 1) or direction not in (0, 1):
        raise ValueError("invalid packet header")
    if not math.isfinite(captured) or captured < 0 or not math.isfinite(onset) or onset < -1:
        raise ValueError("invalid capture clock")
    if span > 48_000*30:
        raise ValueError("invalid source span")
    if start + span >= 2**63:
        raise ValueError("invalid declared source span")
    f = PCMFrame(data[HEADER.size:], rate, channels, sequence, captured, start,
                 None if onset == -1 else onset)
    if not 0 < f.duration_s <= .120001:
        raise ValueError("invalid frame duration")
    return AudioPacket(DIRECTIONS[direction], epoch, f, bool(kind), span)


def decode_control(text: str) -> dict:
    if not isinstance(text, str) or len(text.encode("utf-8")) > MAX_JSON:
        raise ValueError("oversized control")
    def scalar_string(value):
        # JSON escapes can produce lone UTF-16 surrogates despite valid UTF-8 input.
        try:
            value.encode("utf-8")
        except UnicodeEncodeError as error:
            raise ValueError("invalid Unicode scalar string") from error

    def unique(pairs):
        result = {}
        for key, value in pairs:
            scalar_string(key)
            if key in result:
                raise ValueError("duplicate control key")
            result[key] = value
        return result
    def finite_float(token):
        value = float(token)
        if not math.isfinite(value):
            raise ValueError("nonfinite JSON")
        return value
    try:
        value = json.loads(text, object_pairs_hook=unique, parse_float=finite_float,
                           parse_constant=lambda _: (_ for _ in ()).throw(ValueError("nonfinite JSON")))
    except RecursionError as error:
        raise ValueError("control nesting exceeds decoder limit") from error
    if not isinstance(value, dict):
        raise ValueError("control must be an object")
    # Bound container nesting independently of the Python decoder version.
    pending = [(value, 1)]
    while pending:
        node, depth = pending.pop()
        if isinstance(node, (dict, list)):
            if depth > MAX_CONTROL_DEPTH:
                raise ValueError("control nesting exceeds limit")
            children = node.values() if isinstance(node, dict) else node
            pending.extend((child, depth + 1) for child in children)
        elif isinstance(node, str):
            scalar_string(node)
    return value


def validate_config(value: dict) -> dict:
    if set(value) != {"type", "direction", "epoch", "source_lang", "target_lang", "enabled"}:
        raise ValueError("invalid configure fields")
    if value["type"] != "configure" or value["direction"] not in DIRECTIONS:
        raise ValueError("invalid configure operation")
    integer(value["epoch"], "epoch")
    if value["source_lang"] not in (*LANGUAGES, "auto") or value["target_lang"] not in LANGUAGES:
        raise ValueError("unsupported language")
    if type(value["enabled"]) is not bool:
        raise ValueError("enabled must be boolean")
    return dict(value)
