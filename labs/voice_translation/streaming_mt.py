"""Experimental bounded source-context MT; no production registration.

Committed ASR deltas are accumulated into individual source sentences. Draft
translations are never audio commits, and no emitted target prefix is forced
back into the decoder. Structural source coverage is not semantic acceptance.
Only a caller holding the current scope may claim a prepared unit for TTS.
"""
from __future__ import annotations

from collections import deque
from dataclasses import dataclass
import hashlib
import math
import re
import threading
import time
import unicodedata


LANGUAGES = frozenset(('ru', 'uk', 'en'))
BEAM_SIZE = 4
_CLOSERS = frozenset('\"\'»”’)]}')
_ABBREVIATIONS = {
    'en': frozenset(('mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'no', 'vs', 'etc', 'e.g', 'i.e')),
    'ru': frozenset(('г', 'гг', 'ул', 'д', 'стр', 'рис', 'им', 'т', 'е', 'др', 'проф', 'т.е', 'т.д', 'т.п')),
    'uk': frozenset(('р', 'рр', 'м', 'вул', 'буд', 'ст', 'стор', 'рис', 'ім', 'т', 'д', 'ін', 'проф', 'т.д', 'т.ін')),
}


class MTContextError(ValueError):
    pass


class StaleContext(MTContextError):
    pass


class InputConflict(MTContextError):
    pass


class ContextBudgetExceeded(MTContextError):
    pass


class LanguageBoundaryRequired(MTContextError):
    pass


class AlreadyClaimed(MTContextError):
    pass


def _utf8_size(text):
    """Reject non-scalar Unicode at the text boundary with a typed MT error."""
    try:
        return len(text.encode('utf-8'))
    except UnicodeEncodeError as exc:
        raise MTContextError('invalid Unicode in MT text') from exc


def _identifier(value):
    return isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9_.:-]{1,128}', value) is not None


@dataclass(frozen=True)
class MTScope:
    session_id: str
    direction: str
    epoch: int
    source_language: str
    target_language: str

    def __post_init__(self):
        if (not _identifier(self.session_id) or self.direction not in ('incoming', 'outgoing')
                or type(self.epoch) is not int or not 0 <= self.epoch < 2**63
                or self.source_language not in LANGUAGES or self.target_language not in LANGUAGES
                or self.source_language == self.target_language):
            raise MTContextError('explicit session/direction/epoch and direct language pair required')


@dataclass(frozen=True)
class SourceSpan:
    start_frame: int
    end_frame: int
    sample_rate: int

    def __post_init__(self):
        if (type(self.start_frame) is not int or type(self.end_frame) is not int
                or not 0 <= self.start_frame < self.end_frame < 2**63
                or type(self.sample_rate) is not int or self.sample_rate not in (16000, 22050, 24000, 44100, 48000)
                or self.end_frame - self.start_frame > 12 * self.sample_rate):
            raise MTContextError('invalid authoritative ASR delta source span')


@dataclass(frozen=True)
class ASRDelta:
    sequence: int
    text: str
    source_language: str
    source_span: SourceSpan | None = None
    joiner: str = ' '
    utterance_end: bool = False
    mixed_language: bool = False


@dataclass(frozen=True)
class MTPolicy:
    max_sentence_characters: int = 512
    max_pending_characters: int = 1024
    max_ready_units: int = 8
    attention_after_seconds: float = 3.
    max_context_seconds: float = 8.

    def __post_init__(self):
        if (type(self.max_sentence_characters) is not int or not 64 <= self.max_sentence_characters <= 1024
                or type(self.max_pending_characters) is not int
                or not self.max_sentence_characters <= self.max_pending_characters <= 4096
                or type(self.max_ready_units) is not int or not 1 <= self.max_ready_units <= 16
                or not all(type(x) in (int, float) and math.isfinite(x) for x in
                           (self.attention_after_seconds, self.max_context_seconds))
                or not .1 <= self.attention_after_seconds <= self.max_context_seconds <= 8.):
            raise MTContextError('MT context policy outside bounded budgets')


@dataclass(frozen=True)
class SourceUnit:
    scope: MTScope
    number: int
    text: str
    character_start: int
    character_end: int
    source_spans: tuple[SourceSpan, ...]
    source_sequences: tuple[int, ...]
    first_received_at: float
    boundary_available_at: float
    boundary_reason: str
    incomplete_source_risk: bool
    question: bool
    exclamation: bool


@dataclass(frozen=True)
class MTPreview:
    scope: MTScope
    revision: int
    source_text: str
    translated_text: str
    playable: bool = False


@dataclass(frozen=True)
class PreparedTranslation:
    unit: SourceUnit
    translated_text: str
    translation_ms: float


@dataclass(frozen=True)
class MTCommit:
    prepared: PreparedTranslation
    claimed_at: float
    delivery_contract: str = 'at_most_once_claim_no_automatic_audio_retry'


@dataclass(frozen=True)
class _Piece:
    start: int
    end: int
    sequence: int
    received_at: float
    span: SourceSpan | None


def _protected_period(text, index, language, unit_start):
    before = text[unit_start:index]
    previous = text[index - 1] if index else ''
    following = text[index + 1] if index + 1 < len(text) else ''
    if previous.isdigit() and following.isdigit():
        return True  # Decimal/version/date component, not a clause boundary.
    token = re.split(r'\s', before)[-1].lstrip('([«\"')
    if '@' in token or '://' in token or token.casefold().startswith('www.'):
        return True
    if token.casefold() in _ABBREVIATIONS[language]:
        return True
    if re.fullmatch(r'(?:[^\W\d_]\.)*[^\W\d_]', token, flags=re.UNICODE):
        return True  # Initial or dotted abbreviation; unknown meaning stays unknown.
    if re.fullmatch(r'\s*\d{1,3}', before):
        return True  # List number/ordinal at the beginning of a unit.
    if previous.isalpha() and following.isalpha() and following.islower():
        return True  # Internal dot; do not pretend this is a universal tokenizer.
    return False


def sentence_cuts(text, language, *, final=False):
    """Return source character boundaries; retain punctuation and closing quotes.

    A trailing terminator needs right context or explicit utterance completion.
    Ellipses and known abbreviations are deliberately conservative. Newlines,
    commas and semicolons alone do not authorize an irreversible audio commit.
    """
    cuts, index, unit_start = [], 0, 0
    while index < len(text):
        char = text[index]
        if char not in '.?!':
            index += 1
            continue
        end = index + 1
        while end < len(text) and text[end] in '.?!':
            end += 1
        punctuation = text[index:end]
        if (set(punctuation) == {'.'} and len(punctuation) > 1) or (
                punctuation == '.' and _protected_period(text, index, language, unit_start)):
            index = end
            continue
        while end < len(text) and text[end] in _CLOSERS:
            end += 1
        right = end
        while right < len(text) and text[right].isspace():
            right += 1
        if right < len(text) or final:
            cuts.append((end, 'sentence_terminal', False))
            unit_start = end
        index = end
    if final and text[unit_start:].strip():
        cuts.append((len(text), 'explicit_utterance_end', True))
    return cuts


class SentenceMTContext:
    """One captured scope, replaced on epoch/language/session changes.

    translate(text, source_language, target_language) -> str must be a resident
    beam-4 adapter with its own native ModelSlot/lock. It is called outside this
    context's lock so invalidate() remains immediate. No thread is spawned here.
    prepare_next() returns a private draft; claim_for_tts() is the only commit.
    """
    def __init__(self, scope, policy=None, *, clock=time.monotonic):
        if not isinstance(scope, MTScope):
            raise MTContextError('typed MT scope required')
        if policy is not None and not isinstance(policy, MTPolicy):
            raise MTContextError('typed bounded MT policy required')
        self.scope, self.policy, self._clock = scope, policy or MTPolicy(), clock
        self._lock = threading.RLock()
        self._active, self._native_busy = True, False
        self._pending, self._pieces = '', []
        self._buffer_start = self._accepted_characters = 0
        self._next_unit = self._revision = 0
        self._last_sequence = -1
        self._recent = deque(maxlen=16)
        self._ready = deque()
        self._prepared = None
        self._source_format = None
        self._last_source_end = None

    def _check(self, expected_scope=None):
        if not self._active or (expected_scope is not None and expected_scope != self.scope):
            raise StaleContext('MT scope is inactive or mismatched')

    def _time(self):
        value = self._clock()
        if type(value) not in (int, float) or not math.isfinite(value):
            raise MTContextError('finite monotonic clock required')
        return float(value)

    def invalidate(self):
        with self._lock:
            self._active = False
            self._pending, self._pieces = '', []
            self._ready.clear()
            self._recent.clear()
            self._prepared = None
            self._revision += 1

    def status(self):
        with self._lock:
            age = max(0., self._time() - self._pieces[0].received_at) if self._pieces else 0.
            return {'active': self._active, 'pending_characters': len(self._pending),
                    'ready_units': len(self._ready), 'native_busy': self._native_busy,
                    'pending_age_seconds': age,
                    'boundary_attention_required': bool(self._pending and age >= self.policy.attention_after_seconds),
                    'context_deadline_reached': bool(self._pending and age >= self.policy.max_context_seconds),
                    'auto_partial_commit': False, 'semantic_acceptance': 'not_evaluated',
                    'code_switch_quality_verified': False}

    def _units(self, text, pieces, now, final):
        cuts = sentence_cuts(text, self.scope.source_language, final=final)
        units, begin = [], 0
        for end, reason, incomplete in cuts:
            value = text[begin:end].strip()
            if not value:
                begin = end
                continue
            if not any(char.isalnum() for char in value):
                raise MTContextError('standalone punctuation cannot become an audio unit')
            if len(value) > self.policy.max_sentence_characters:
                raise ContextBudgetExceeded('sentence exceeds configured source budget; no truncation performed')
            absolute_start, absolute_end = self._buffer_start + begin, self._buffer_start + end
            owners = [p for p in pieces if p.start < absolute_end and p.end > absolute_start]
            spans = tuple(dict.fromkeys(p.span for p in owners if p.span is not None))
            units.append(SourceUnit(self.scope, self._next_unit + len(units), value,
                absolute_start, absolute_end, spans, tuple(dict.fromkeys(p.sequence for p in owners)),
                min(p.received_at for p in owners), now, reason, incomplete,
                '?' in value.rstrip(''.join(_CLOSERS))[-3:], '!' in value.rstrip(''.join(_CLOSERS))[-3:]))
            begin = end
        remaining = text[begin:]
        if not remaining.strip():
            begin, remaining = len(text), ''  # Trailing whitespace is not an unfinished utterance.
        if (len(remaining) > self.policy.max_pending_characters
                or len(self._ready) + len(units) > self.policy.max_ready_units):
            raise ContextBudgetExceeded('pending/ready MT budget reached; caller must apply backpressure')
        return units, remaining, self._buffer_start + begin

    def push(self, delta, *, expected_scope=None):
        if (not isinstance(delta, ASRDelta) or type(delta.sequence) is not int or not 0 <= delta.sequence < 2**63
                or not isinstance(delta.text, str) or not delta.text.strip() or len(delta.text) > 4096
                or _utf8_size(delta.text) > 16384 or delta.joiner not in ('', ' ')
                or type(delta.utterance_end) is not bool or type(delta.mixed_language) is not bool
                or (delta.source_span is not None and not isinstance(delta.source_span, SourceSpan))
                or any(ord(c) < 32 and c not in '\t\n\r' for c in delta.text)):
            raise MTContextError('invalid bounded committed ASR delta')
        if (delta.source_language != self.scope.source_language or delta.mixed_language
                or (delta.source_language in ('ru', 'uk') and any(
                    unicodedata.name(char, '').startswith('LATIN ') for char in delta.text))
                or (delta.source_language == 'en' and any(
                    unicodedata.name(char, '').startswith('CYRILLIC ') for char in delta.text))):
            raise LanguageBoundaryRequired('explicit language boundary required; mixed-script translation is unverified')
        fingerprint = hashlib.sha256(repr(delta).encode()).hexdigest()
        with self._lock:
            self._check(expected_scope)
            for sequence, previous in self._recent:
                if sequence == delta.sequence:
                    if previous != fingerprint:
                        raise InputConflict('replayed ASR delta changed')
                    return {'replayed': True, 'new_units': 0}
            if delta.sequence != self._last_sequence + 1:
                raise InputConflict('ASR delta sequence gap or stale replay; nothing appended')
            now = self._time()
            if self._pieces and now - self._pieces[0].received_at >= self.policy.max_context_seconds and not delta.utterance_end:
                raise ContextBudgetExceeded('context deadline requires explicit utterance completion or cancel')
            rate = delta.source_span.sample_rate if delta.source_span is not None else 'text_only'
            if self._source_format is not None and rate != self._source_format:
                raise InputConflict('source timing provenance changed within MT scope')
            if delta.source_span is not None and self._last_source_end is not None and delta.source_span.start_frame < self._last_source_end:
                raise InputConflict('committed ASR source spans overlap; no source replay permitted')
            joiner = delta.joiner if self._accepted_characters and not delta.text[0].isspace() else ''
            # A punctuation-only suffix belongs to the previous lexical text.
            if delta.text[0] in ',.;:?!…»”)]}':
                joiner = ''
            addition = joiner + delta.text
            text = self._pending + addition
            pieces = self._pieces + [_Piece(self._accepted_characters, self._accepted_characters + len(addition),
                                             delta.sequence, now, delta.source_span)]
            units, remaining, start = self._units(text, pieces, now, delta.utterance_end)
            # Mutation starts only after all parsing and capacity checks succeed.
            self._ready.extend(units)
            self._next_unit += len(units)
            self._pending, self._buffer_start = remaining, start
            self._accepted_characters += len(addition)
            self._pieces = [p for p in pieces if p.end > start]
            self._last_sequence = delta.sequence
            self._recent.append((delta.sequence, fingerprint))
            self._source_format = rate
            self._last_source_end = delta.source_span.end_frame if delta.source_span is not None else None
            self._revision += 1
            return {'replayed': False, 'new_units': len(units)}

    def finish(self, *, expected_scope=None):
        """Explicit VAD/operator utterance end, not a guessed semantic boundary."""
        with self._lock:
            self._check(expected_scope)
            if not self._pending.strip():
                return 0
            units, remaining, start = self._units(self._pending, self._pieces, self._time(), True)
            self._ready.extend(units)
            self._next_unit += len(units)
            self._pending, self._buffer_start = remaining, start
            self._pieces = [p for p in self._pieces if p.end > start]
            self._revision += 1
            return len(units)

    @staticmethod
    def _translate(translate, text, scope):
        output = translate(text, scope.source_language, scope.target_language)
        if not isinstance(output, str) or not output.strip() or len(output) > 16000:
            raise MTContextError('empty/oversized MT result; source unit remains unclaimed')
        _utf8_size(output)
        return output.strip()

    def preview(self, translate):
        """Optional revisable full-context draft. This type cannot be claimed."""
        with self._lock:
            self._check()
            if self._native_busy:
                raise MTContextError('native call already in progress for this scope')
            if not self._pending.strip():
                return None
            text, revision = self._pending.strip(), self._revision
            self._native_busy = True
        try:
            output = self._translate(translate, text, self.scope)
            with self._lock:
                self._check()
                if revision != self._revision:
                    raise StaleContext('source changed while optional MT preview was running')
                return MTPreview(self.scope, revision, text, output)
        finally:
            with self._lock:
                self._native_busy = False

    def prepare_next(self, translate):
        with self._lock:
            self._check()
            if self._native_busy:
                raise MTContextError('native call already in progress for this scope')
            if self._prepared is not None:
                return self._prepared
            if not self._ready:
                return None
            unit = self._ready[0]
            self._native_busy = True
        started = time.monotonic_ns()
        try:
            output = self._translate(translate, unit.text, self.scope)
            elapsed = (time.monotonic_ns() - started) / 1e6
            with self._lock:
                self._check()
                if not self._ready or self._ready[0] is not unit:
                    raise StaleContext('prepared source unit no longer belongs to the current scope')
                self._prepared = PreparedTranslation(unit, output, elapsed)
                return self._prepared
        finally:
            with self._lock:
                self._native_busy = False

    def claim_for_tts(self, prepared, *, expected_scope):
        with self._lock:
            self._check(expected_scope)
            if not isinstance(prepared, PreparedTranslation) or prepared is not self._prepared:
                raise AlreadyClaimed('only the current prepared unit may be claimed once; previews are not audio')
            if not self._ready or self._ready[0] is not prepared.unit:
                raise AlreadyClaimed('source unit already consumed')
            commit = MTCommit(prepared, self._time())
            self._ready.popleft()
            self._prepared = None
            return commit
