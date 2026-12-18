"""Optional, bounded libopus transport for 48 kHz PCM16LE audio.

Each object belongs to one direction of one negotiated stream. Keep it alive
across frames; close/reset both peers at an epoch change. Importing this module
does not search for or load libopus. Construct it only after Opus is selected;
PCM transport has no codec dependency. No model or library is downloaded.

The contract is exactly 20 ms (960 samples/channel), mono or stereo, with raw
Opus packets rather than an Ogg container. Defaults are 128 kbit/s mono and
192 kbit/s stereo, AUDIO application, complexity 10 and constrained VBR. Opus
is lossy: encode once from source PCM and decode once at the destination.
Packet-loss concealment/FEC are deliberately not implicit in this adapter.

API/constants verified against the primary Xiph documentation and headers:
https://www.opus-codec.org/docs/opus_api-1.5/group__opus__encoder.html
https://www.opus-codec.org/docs/opus_api-1.5/group__opus__decoder.html
https://www.opus-codec.org/docs/opus_api-1.5/group__opus__encoderctls.html
https://github.com/xiph/opus/blob/main/include/opus_defines.h
"""
from __future__ import annotations

from array import array
import ctypes as C
from ctypes.util import find_library
import os
from pathlib import Path
import sys
import threading
import weakref

SAMPLE_RATE = 48_000
FRAME_MS = 20
FRAME_SAMPLES = 960
# Xiph recommends a 4000-byte output buffer. This bounds inbound packets too;
# bitrate is controlled with the encoder CTL, never by shrinking this buffer.
MAX_PACKET_BYTES = 4000
DEFAULT_BITRATES = {1: 128_000, 2: 192_000}

_APPLICATION_AUDIO = 2049
_BANDWIDTH_FULLBAND = 1105
_SET_BITRATE = 4002
_SET_MAX_BANDWIDTH = 4004
_SET_VBR = 4006
_SET_COMPLEXITY = 4010
_SET_INBAND_FEC = 4012
_SET_DTX = 4016
_SET_VBR_CONSTRAINT = 4020
_SET_FORCE_CHANNELS = 4022
_GET_LOOKAHEAD = 4027
_RESET_STATE = 4028
_SET_LSB_DEPTH = 4036


class OpusError(RuntimeError):
    """libopus failed; a negative native result is never an audio payload."""


class OpusUnavailable(OpusError):
    """Opus was explicitly requested but its optional native library is absent."""


class InvalidOpusPacket(ValueError):
    """The packet violates the negotiated bounded 20 ms stream contract."""


def _channels(value: int) -> int:
    if type(value) is not int or value not in (1, 2):
        raise ValueError("Opus requires exactly one or two channels")
    return value


def _load_library():
    # Useful for an explicitly installed Windows DLL. Never resolve a supplied
    # relative path through cwd/PATH and never download a missing dependency.
    explicit = os.environ.get("EMERGMESH_OPUS_LIBRARY")
    if explicit:
        path = Path(explicit)
        if not path.is_absolute():
            raise OpusUnavailable("EMERGMESH_OPUS_LIBRARY must be an absolute existing library file")
        try:
            path = path.resolve(strict=True)
        except (OSError, RuntimeError) as exc:
            raise OpusUnavailable("EMERGMESH_OPUS_LIBRARY does not resolve to an existing library file") from exc
        if not path.is_file():
            raise OpusUnavailable("EMERGMESH_OPUS_LIBRARY must name a regular library file")
        name = str(path)
    else:
        name = find_library("opus")
    if not name:
        raise OpusUnavailable("libopus is unavailable; select PCM or install libopus explicitly")
    try:
        lib = C.CDLL(name)
        u8p, i16p, intp = C.POINTER(C.c_ubyte), C.POINTER(C.c_int16), C.POINTER(C.c_int)
        signatures = {
            "opus_encoder_create": ([C.c_int32, C.c_int, C.c_int, intp], C.c_void_p),
            "opus_encoder_destroy": ([C.c_void_p], None),
            "opus_encode": ([C.c_void_p, i16p, C.c_int, u8p, C.c_int32], C.c_int32),
            "opus_decoder_create": ([C.c_int32, C.c_int, intp], C.c_void_p),
            "opus_decoder_destroy": ([C.c_void_p], None),
            "opus_decode": ([C.c_void_p, u8p, C.c_int32, i16p, C.c_int, C.c_int], C.c_int),
            "opus_packet_get_nb_samples": ([u8p, C.c_int32, C.c_int32], C.c_int),
            "opus_strerror": ([C.c_int], C.c_char_p),
            "opus_get_version_string": ([], C.c_char_p),
            # Only the fixed arguments of each variadic CTL are declared.
            # Every extra scalar is explicitly a c_int; getters use byref.
            "opus_encoder_ctl": ([C.c_void_p, C.c_int], C.c_int),
            "opus_decoder_ctl": ([C.c_void_p, C.c_int], C.c_int),
        }
        for symbol, (arguments, result) in signatures.items():
            function = getattr(lib, symbol)
            function.argtypes, function.restype = arguments, result
        return lib
    except (OSError, AttributeError) as exc:
        raise OpusUnavailable(f"libopus could not be loaded: {exc}") from exc


def probe() -> dict:
    """Explicit read-only capability probe; does not instantiate a codec."""
    try:
        lib = _load_library()
        return {"available": True, "version": lib.opus_get_version_string().decode("utf-8"),
                "sample_rate": SAMPLE_RATE, "frame_ms": FRAME_MS,
                "default_bitrates": dict(DEFAULT_BITRATES)}
    except OpusUnavailable as exc:
        return {"available": False, "version": None, "error": str(exc)}


def _native_pcm(data: bytes) -> bytes:
    if sys.byteorder == "little":
        return data
    samples = array("h")
    samples.frombytes(data)
    samples.byteswap()
    return samples.tobytes()


class _State:
    def _attach(self, lib, pointer, destroy):
        self._lib, self._state = lib, pointer
        self._lock = threading.RLock()
        self._finalizer = weakref.finalize(self, destroy, pointer)
        self.version = lib.opus_get_version_string().decode("utf-8")

    def _check(self, result: int, operation: str) -> int:
        if result < 0:
            message = self._lib.opus_strerror(result).decode("utf-8", "replace")
            raise OpusError(f"{operation}: {message} ({result})")
        return result

    def _require_open(self):
        if self._state is None:
            raise OpusError("codec is closed")

    @property
    def closed(self) -> bool:
        return self._state is None

    def close(self):
        with self._lock:
            self._finalizer()
            self._state = None

    def __enter__(self):
        self._require_open()
        return self

    def __exit__(self, *_):
        self.close()


class OpusEncoder(_State):
    """Stateful PCM16LE -> raw Opus; one call is exactly 20 ms."""

    def __init__(self, channels: int = 1, bitrate: int | None = None):
        self.channels = _channels(channels)
        self.bitrate = DEFAULT_BITRATES[channels] if bitrate is None else bitrate
        if type(self.bitrate) is not int or self.bitrate not in (128_000, 192_000):
            raise ValueError("supported high-quality bitrates are 128000 and 192000")
        self.pcm_bytes = FRAME_SAMPLES * channels * 2
        lib, error = _load_library(), C.c_int()
        pointer = lib.opus_encoder_create(SAMPLE_RATE, channels, _APPLICATION_AUDIO, C.byref(error))
        if not pointer or error.value != 0:
            if pointer:
                lib.opus_encoder_destroy(pointer)
            raise OpusError(f"opus_encoder_create failed ({error.value})")
        self._attach(lib, pointer, lib.opus_encoder_destroy)
        try:
            for request, value in ((_SET_BITRATE, self.bitrate), (_SET_COMPLEXITY, 10),
                                   (_SET_VBR, 1), (_SET_VBR_CONSTRAINT, 1),
                                   (_SET_MAX_BANDWIDTH, _BANDWIDTH_FULLBAND),
                                   (_SET_FORCE_CHANNELS, channels), (_SET_INBAND_FEC, 0),
                                   (_SET_DTX, 0), (_SET_LSB_DEPTH, 16)):
                self._check(lib.opus_encoder_ctl(pointer, request, C.c_int(value)), "encoder_ctl")
            delay = C.c_int()
            self._check(lib.opus_encoder_ctl(pointer, _GET_LOOKAHEAD, C.byref(delay)), "get_lookahead")
            self.lookahead_samples = delay.value
        except Exception:
            self.close()
            raise

    @property
    def algorithmic_delay_ms(self) -> float:
        """Queried codec delay; excludes 20 ms packetization and network delay."""
        return self.lookahead_samples * 1000 / SAMPLE_RATE

    def encode(self, pcm: bytes) -> bytes:
        if not isinstance(pcm, bytes) or len(pcm) != self.pcm_bytes:
            raise ValueError(f"PCM must be exactly {self.pcm_bytes} bytes of 20 ms PCM16LE")
        samples = (C.c_int16 * (FRAME_SAMPLES * self.channels)).from_buffer_copy(_native_pcm(pcm))
        packet = (C.c_ubyte * MAX_PACKET_BYTES)()
        with self._lock:
            self._require_open()
            size = self._check(self._lib.opus_encode(self._state, samples, FRAME_SAMPLES,
                                                   packet, MAX_PACKET_BYTES), "opus_encode")
            if not 0 < size <= MAX_PACKET_BYTES:
                raise OpusError("libopus returned an invalid packet size")
            return bytes(packet[:size])

    def reset(self):
        """Reset codec history at a negotiated discontinuity, preserving CTLs."""
        with self._lock:
            self._require_open()
            self._check(self._lib.opus_encoder_ctl(self._state, _RESET_STATE), "encoder_reset")


class OpusDecoder(_State):
    """Stateful raw Opus -> PCM16LE, bounded to one negotiated 20 ms frame."""

    def __init__(self, channels: int = 1):
        self.channels = _channels(channels)
        self.pcm_bytes = FRAME_SAMPLES * channels * 2
        lib, error = _load_library(), C.c_int()
        pointer = lib.opus_decoder_create(SAMPLE_RATE, channels, C.byref(error))
        if not pointer or error.value != 0:
            if pointer:
                lib.opus_decoder_destroy(pointer)
            raise OpusError(f"opus_decoder_create failed ({error.value})")
        self._attach(lib, pointer, lib.opus_decoder_destroy)

    def decode(self, packet: bytes) -> bytes:
        # Reject empty packets instead of silently turning them into PLC audio.
        if not isinstance(packet, bytes) or not 0 < len(packet) <= MAX_PACKET_BYTES:
            raise InvalidOpusPacket(f"Opus packet must contain 1..{MAX_PACKET_BYTES} bytes")
        data = (C.c_ubyte * len(packet)).from_buffer_copy(packet)
        with self._lock:
            self._require_open()
            samples = self._lib.opus_packet_get_nb_samples(data, len(packet), SAMPLE_RATE)
            if samples != FRAME_SAMPLES:
                raise InvalidOpusPacket("Opus packet must describe exactly 20 ms of audio")
            pcm = (C.c_int16 * (FRAME_SAMPLES * self.channels))()
            count = self._lib.opus_decode(self._state, data, len(packet), pcm, FRAME_SAMPLES, 0)
            if count < 0:
                message = self._lib.opus_strerror(count).decode("utf-8", "replace")
                raise InvalidOpusPacket(f"invalid Opus payload: {message} ({count})")
            if count != FRAME_SAMPLES:
                raise InvalidOpusPacket("decoded duration does not match the negotiated 20 ms")
            # The byte swap is symmetrical: native i16 -> wire little-endian.
            return _native_pcm(bytes(pcm))

    def reset(self):
        with self._lock:
            self._require_open()
            self._check(self._lib.opus_decoder_ctl(self._state, _RESET_STATE), "decoder_reset")
