"""Finite, sanitized TTS input refusals; never a general nonfatal error policy.

Only the authenticated remote adapter may reconstruct one of these refusals
from an explicit terminal error before any audio. Native, permission, transport
and cleanup failures retain their ordinary fatal path.
"""
from __future__ import annotations


HOLOS_INPUT_REJECTIONS = frozenset({
    'HolosNumericTextUnsupported',
    'HolosMixedOrUnsupportedSymbols',
    'HolosAbbreviationUnsupported',
    'HolosPhonemeVocabularyUnsupported',
})


class TTSFrontendRejected(RuntimeError):
    """One rejected input segment, with no exception text or speaker data."""

    def __init__(self, error_type: str):
        if type(error_type) is not str or error_type not in HOLOS_INPUT_REJECTIONS:
            raise ValueError('unsupported TTS input refusal type')
        self.error_type = error_type
        super().__init__(error_type)


def remote_frontend_rejection(event, *, audio_seen: bool, recycle_required: bool):
    """Return a typed refusal only for an unambiguous pre-audio terminal event.

    Missing/false-like flags (0, null, strings) do not qualify. A previously
    observed poisoned backend cannot clear its state with a later error event.
    Unknown event/type values are handled as failures by the caller.
    """
    if (type(event) is dict and event.get('type') == 'error'
            and event.get('recycle_required') is False
            and audio_seen is False and recycle_required is False
            and type(event.get('error_type')) is str
            and event['error_type'] in HOLOS_INPUT_REJECTIONS):
        return TTSFrontendRejected(event['error_type'])
    return None
