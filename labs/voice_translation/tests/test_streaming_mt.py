"""Structural/cancellation regression only; fake MT proves no language quality."""
import threading
import unittest

from labs.voice_translation.streaming_mt import (
    ASRDelta, AlreadyClaimed, ContextBudgetExceeded, InputConflict,
    LanguageBoundaryRequired, MTContextError, MTPolicy, MTScope,
    SentenceMTContext, SourceSpan, StaleContext, sentence_cuts)


class Clock:
    def __init__(self): self.value = 0.
    def __call__(self): return self.value


def scope(epoch=1, session='session-a', source='en', target='uk'):
    return MTScope(session, 'incoming', epoch, source, target)


class FakeMT:
    def __init__(self): self.calls = []
    def __call__(self, text, source, target):
        self.calls.append((text, source, target))
        return 'FAKE_OUTPUT_' + str(len(self.calls))


def drain(context, mt):
    results = []
    while (prepared := context.prepare_next(mt)) is not None:
        results.append(context.claim_for_tts(prepared, expected_scope=context.scope))
    return results


class StreamingMTTests(unittest.TestCase):
    def test_every_source_sentence_is_dispatched_once_and_claims_cannot_replay(self):
        context, mt = SentenceMTContext(scope()), FakeMT()
        text = 'Hello. The meeting starts in five minutes. We are ready to continue.'
        context.push(ASRDelta(0, text, 'en', utterance_end=True))
        commits = drain(context, mt)
        self.assertEqual([x[0] for x in mt.calls],
            ['Hello.', 'The meeting starts in five minutes.', 'We are ready to continue.'])
        self.assertEqual(''.join(c.prepared.unit.text for c in commits).replace(' ', ''), text.replace(' ', ''))
        with self.assertRaises(AlreadyClaimed):
            context.claim_for_tts(commits[0].prepared, expected_scope=context.scope)
        self.assertEqual(drain(context, mt), [])
        self.assertEqual(context.status()['semantic_acceptance'], 'not_evaluated')

    def test_revisable_preview_cannot_freeze_missing_in_before_full_context(self):
        context = SentenceMTContext(scope(source='ru', target='en'))
        calls = []
        def fake(text, _source, _target):
            calls.append(text)
            return 'All scientific' if text == 'Во всех научных' else 'In all scientific matters, including psychology,'
        context.push(ASRDelta(0, 'Во всех научных', 'ru'))
        preview = context.preview(fake)
        self.assertFalse(preview.playable)
        with self.assertRaises(AlreadyClaimed):
            context.claim_for_tts(preview, expected_scope=context.scope)
        self.assertIsNone(context.prepare_next(fake))
        context.push(ASRDelta(1, 'вопросах, включая психологию,', 'ru', utterance_end=True))
        commit = drain(context, fake)[0]
        self.assertEqual(commit.prepared.translated_text, 'In all scientific matters, including psychology,')
        self.assertEqual(calls, ['Во всех научных', 'Во всех научных вопросах, включая психологию,'])
        self.assertTrue(commit.prepared.unit.incomplete_source_risk)
        # This fabricated behavior tests revisability, not Marian's accuracy.

    def test_decimals_initials_abbreviations_and_question_exclamation_remain_intact(self):
        text = 'Dr. A. Smith has 3.14 units. "Can you hear me?!" Yes!'
        cuts = sentence_cuts(text, 'en', final=True)
        begin, pieces = 0, []
        for end, _, _ in cuts:
            pieces.append(text[begin:end].strip()); begin = end
        self.assertEqual(pieces, ['Dr. A. Smith has 3.14 units.', '"Can you hear me?!"', 'Yes!'])
        context, mt = SentenceMTContext(scope()), FakeMT()
        context.push(ASRDelta(0, text, 'en', utterance_end=True))
        units = [c.prepared.unit for c in drain(context, mt)]
        self.assertTrue(units[1].question); self.assertTrue(units[1].exclamation)
        self.assertEqual(mt.calls[0][0], pieces[0])

    def test_raw_joiner_handles_split_decimal_and_tail_requires_right_context(self):
        context, mt = SentenceMTContext(scope()), FakeMT()
        context.push(ASRDelta(0, 'The value is 3.', 'en'))
        self.assertIsNone(context.prepare_next(mt))
        context.push(ASRDelta(1, '14. Next sentence.', 'en', joiner=''))
        self.assertEqual(drain(context, mt)[0].prepared.unit.text, 'The value is 3.14.')
        self.assertIsNone(context.prepare_next(mt))
        context.finish()
        self.assertEqual(drain(context, mt)[0].prepared.unit.text, 'Next sentence.')

    def test_ellipsis_comma_and_semicolon_do_not_force_partial_audio(self):
        context, mt = SentenceMTContext(scope()), FakeMT()
        context.push(ASRDelta(0, 'However... because of the channels, styles; perhaps', 'en'))
        self.assertEqual(drain(context, mt), [])
        context.finish()
        unit = drain(context, mt)[0].prepared.unit
        self.assertEqual(unit.boundary_reason, 'explicit_utterance_end')
        self.assertTrue(unit.incomplete_source_risk)

    def test_duplicate_delta_is_inert_and_conflict_gap_overlap_are_atomic(self):
        context = SentenceMTContext(scope())
        first = ASRDelta(0, 'Hello.', 'en', SourceSpan(0, 4800, 48000), utterance_end=True)
        context.push(first)
        self.assertTrue(context.push(first)['replayed'])
        for item in (ASRDelta(0, 'Changed.', 'en'), ASRDelta(2, 'Gap.', 'en'),
                     ASRDelta(1, 'Overlap.', 'en', SourceSpan(2000, 8000, 48000))):
            with self.assertRaises(InputConflict): context.push(item)
        context.push(ASRDelta(1, 'World.', 'en', SourceSpan(4800, 9600, 48000), utterance_end=True))
        self.assertEqual([c.prepared.unit.text for c in drain(context, FakeMT())], ['Hello.', 'World.'])

    def test_ready_queue_overflow_does_not_consume_or_drop_new_source(self):
        context = SentenceMTContext(scope(), MTPolicy(max_ready_units=1))
        context.push(ASRDelta(0, 'First', 'en'))
        with self.assertRaises(ContextBudgetExceeded):
            context.push(ASRDelta(1, 'sentence. Second sentence.', 'en', utterance_end=True))
        self.assertEqual(context.status()['pending_characters'], len('First'))
        context.finish(); self.assertEqual(drain(context, FakeMT())[0].prepared.unit.text, 'First')
        context.push(ASRDelta(1, 'Second sentence.', 'en', utterance_end=True))
        self.assertEqual(drain(context, FakeMT())[0].prepared.unit.text, 'Second sentence.')

    def test_deadline_requests_boundary_and_never_automatically_commits_prefix(self):
        clock = Clock(); context = SentenceMTContext(scope(), clock=clock)
        context.push(ASRDelta(0, 'In all scientific', 'en'))
        clock.value = 3.1
        self.assertTrue(context.status()['boundary_attention_required'])
        self.assertIsNone(context.prepare_next(FakeMT()))
        clock.value = 8.1
        with self.assertRaises(ContextBudgetExceeded): context.push(ASRDelta(1, 'matters', 'en'))
        context.finish()
        self.assertTrue(drain(context, FakeMT())[0].prepared.unit.incomplete_source_risk)

    def test_language_scope_and_mixed_script_fail_before_appending(self):
        context = SentenceMTContext(scope(source='ru', target='en'))
        for item in (ASRDelta(0, 'Вітаю.', 'uk'), ASRDelta(0, 'Привет hello.', 'ru'),
                     ASRDelta(0, 'Привет café.', 'ru'),
                     ASRDelta(0, 'Привіт друже.', 'ru', mixed_language=True)):
            with self.assertRaises(LanguageBoundaryRequired): context.push(item)
        self.assertEqual(context.status()['pending_characters'], 0)
        english = SentenceMTContext(scope())
        for text in ('Ёлка.', 'Їжак.'):
            with self.assertRaises(LanguageBoundaryRequired): english.push(ASRDelta(0, text, 'en'))
        self.assertEqual(english.status()['pending_characters'], 0)
        with self.assertRaises(StaleContext):
            context.push(ASRDelta(0, 'Привет.', 'ru'), expected_scope=scope(epoch=2, source='ru', target='en'))

    def test_source_spans_are_delta_coverage_not_invented_word_timestamps(self):
        clock=Clock(); context=SentenceMTContext(scope(), clock=clock)
        span=SourceSpan(48000, 96000, 48000)
        context.push(ASRDelta(0, 'Hello. Goodbye.', 'en', span))
        clock.value=.6; context.finish()
        units=[c.prepared.unit for c in drain(context, FakeMT())]
        self.assertEqual([u.source_spans for u in units], [(span,), (span,)])
        self.assertEqual([u.source_sequences for u in units], [(0,), (0,)])
        self.assertEqual(units[1].boundary_available_at-units[1].first_received_at, .6)

    def test_prepare_is_cached_until_single_claim_and_failed_mt_does_not_drop_unit(self):
        context, mt = SentenceMTContext(scope()), FakeMT()
        context.push(ASRDelta(0, 'Hello.', 'en', utterance_end=True))
        with self.assertRaises(MTContextError): context.prepare_next(lambda *_: '')
        prepared=context.prepare_next(mt)
        self.assertIs(context.prepare_next(mt), prepared)
        self.assertEqual(len(mt.calls), 1)
        context.claim_for_tts(prepared, expected_scope=context.scope)
        self.assertIsNone(context.prepare_next(mt))

    def test_cancel_during_native_call_fences_old_result_and_new_scope_is_independent(self):
        context = SentenceMTContext(scope()); context.push(ASRDelta(0, 'Hello.', 'en', utterance_end=True))
        started, release = threading.Event(), threading.Event(); errors=[]
        def native(*_): started.set(); self.assertTrue(release.wait(2)); return 'STALE_FAKE'
        def run():
            try: context.prepare_next(native)
            except Exception as error: errors.append(error)
        thread=threading.Thread(target=run); thread.start()
        self.assertTrue(started.wait(2)); context.invalidate()
        fresh=SentenceMTContext(scope(epoch=2)); fresh.push(ASRDelta(0, 'New.', 'en', utterance_end=True))
        self.assertEqual(len(drain(fresh, FakeMT())), 1)
        release.set(); thread.join(2)
        self.assertFalse(thread.is_alive()); self.assertIsInstance(errors[0], StaleContext)
        self.assertEqual(context.status()['ready_units'], 0)

    def test_cancelled_prepared_result_cannot_be_claimed_in_another_session(self):
        context=SentenceMTContext(scope()); context.push(ASRDelta(0, 'Hello.', 'en', utterance_end=True))
        prepared=context.prepare_next(FakeMT()); context.invalidate()
        with self.assertRaises(StaleContext): context.claim_for_tts(prepared, expected_scope=context.scope)
        other=SentenceMTContext(scope(session='session-b'))
        with self.assertRaises(AlreadyClaimed): other.claim_for_tts(prepared, expected_scope=other.scope)

    def test_invalid_unicode_never_consumes_source_or_prepared_unit(self):
        context = SentenceMTContext(scope())
        for bad in ('bad\ud800', 'bad\udfff', '\ud83d\ude00'):
            with self.subTest(bad=repr(bad)):
                with self.assertRaises(MTContextError):
                    context.push(ASRDelta(0, bad, 'en', utterance_end=True))
                self.assertEqual(context.status()['ready_units'], 0)
        valid = ASRDelta(0, 'Hello \U0001f30d!', 'en', utterance_end=True)
        self.assertEqual(context.push(valid)['new_units'], 1)
        for bad in ('bad\ud800', 'bad\udfff', '\ud83d\ude00'):
            with self.subTest(output=repr(bad)):
                with self.assertRaises(MTContextError):
                    context.prepare_next(lambda *args: bad)
                self.assertEqual(context.status()['ready_units'], 1)
                self.assertFalse(context.status()['native_busy'])
        prepared = context.prepare_next(lambda *args: 'Valid \U0001f30d!')
        self.assertEqual(context.claim_for_tts(prepared, expected_scope=context.scope).prepared.translated_text,
                         'Valid \U0001f30d!')
        self.assertEqual(context.status()['ready_units'], 0)

    def test_trailing_whitespace_cannot_expire_a_completed_utterance(self):
        clock=Clock(); context=SentenceMTContext(scope(), clock=clock)
        context.push(ASRDelta(0, 'Hello.  ', 'en', utterance_end=True)); drain(context, FakeMT())
        clock.value=100.
        self.assertFalse(context.status()['boundary_attention_required'])
        context.push(ASRDelta(1, 'Next.', 'en', utterance_end=True))
        self.assertEqual(len(drain(context, FakeMT())), 1)


if __name__ == '__main__': unittest.main()
