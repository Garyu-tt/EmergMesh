"""Schedule/artifact contracts; fake native output is never a semantic score."""
from contextlib import redirect_stdout
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from labs.voice_translation import mt_context_benchmark as candidate


class MTContextBenchmarkTests(unittest.TestCase):
    def test_plan_never_constructs_model_or_probes_hardware(self):
        output=io.StringIO()
        with (patch.object(candidate.baseline,'MarianResident',side_effect=AssertionError('no model')),
              patch.object(candidate,'probe_hardware',side_effect=AssertionError('no hardware')),
              redirect_stdout(output)):
            self.assertEqual(candidate.main(['--plan','--include-observed','--include-boundaries']),0)
        result=json.loads(output.getvalue())
        self.assertEqual(result['cases'],23)
        self.assertEqual(result['comparisons_per_repetition'],50)
        self.assertIsNone(result['end_to_end_latency_ms'])

    def test_sentence_context_records_exact_dispatch_without_claiming_semantics_or_audio(self):
        case={'id':'fixture','language':'en','target':'uk','text':'Hello. Can you hear me?!',
              'chunks':('Hello. Can you',' hear me?!'),'joiners':('','')}
        calls=[]
        def fake(selected,beam,prefix,role):
            calls.append((selected['text'],beam,prefix,role))
            return {'status':'ok','output_text':'FAKE_'+str(len(calls))}
        result=candidate.sentence_context(case,fake,previews=True)
        self.assertEqual([x[0] for x in calls if x[3]=='source_unit'],['Hello.','Can you hear me?!'])
        self.assertTrue(all(x[1]==4 and x[2]==() for x in calls))
        self.assertTrue(result['source_dispatch_ignoring_whitespace_exact'])
        self.assertFalse(result['audio_generated']);self.assertIsNone(result['quality_score'])
        self.assertIsNone(result['end_to_end_latency_ms'])
        self.assertEqual(result['semantic_acceptance'],'manual_comparison_required')
        self.assertFalse(result['uncommitted_previews'][0]['playable'])
        self.assertIsNone(result['total_actual_mt_ms_including_optional_previews'])
        self.assertEqual(result['source_units'][1]['simulated_text_buffer_wait_ms'],600.)
        json.dumps(result,allow_nan=False)

    def test_numerals_are_reported_as_holos_conflict_not_silently_removed(self):
        value=candidate.lexical_target_diagnostics('Значення 3,14. Ви мене чуєте?','uk')
        self.assertTrue(value['digits_present']);self.assertTrue(value['holos_uk_known_lexical_conflict'])
        self.assertFalse(value['full_tts_frontend_exercised'])
        self.assertTrue(value['question_mark_present'])

    def test_native_failure_cannot_be_turned_into_successful_structural_acceptance(self):
        case={'id':'fixture','language':'en','target':'uk','text':'Hello.',
              'chunks':('Hello.',),'joiners':('',)}
        for result in ({'status':'failed','output_text':None},
                       {'status':'ok','output_text':'FAKE_TRUNCATED','output_token_count':384,'decoder_limit_tokens':384}):
            with self.subTest(result=result), self.assertRaises(RuntimeError):
                candidate.sentence_context(case,lambda *_:result)

    def test_complete_cli_artifacts_with_fake_mt_keep_acceptance_and_e2e_unset(self):
        class FakeEngine:
            loads=[{'model_key':'ru:en','effective_compute_type':'synthetic_fixture'}]
            def translate(self,case,beam,forced_tokens=()):
                return {'output_text':'FAKE_OUTPUT','target_tokens':list(forced_tokens)+['FAKE'],
                        'native_translate_ms':None,'quality_score':None}
        class NoHardwareSampler:
            failure=None
            def __init__(self,*_):pass
            def __enter__(self):return self
            def __exit__(self,*_):pass
        with tempfile.TemporaryDirectory() as name:
            destination=Path(name)/'new-results'
            with (patch.object(candidate.baseline,'model_specs',return_value=({'ru:en':{}},{'config_sha256':None})),
                  patch.object(candidate.baseline,'inventories',return_value=[]),
                  patch.object(candidate.baseline,'MarianResident',return_value=FakeEngine()),
                  patch.object(candidate,'package_versions',return_value={'synthetic_fixture':True}),
                  patch.object(candidate,'probe_hardware',return_value={'synthetic_fixture':True}),
                  patch.object(candidate,'GpuSampler',NoHardwareSampler)):
                result=candidate.main(['--config','unused-fixture','--out',str(destination),
                                       '--pairs','ru:en','--include-observed','--warmup','0'])
            self.assertEqual(result,0)
            summary=json.loads((destination/'summary.json').read_text())
            self.assertEqual(summary['completed_comparisons'],14)
            self.assertEqual(summary['semantic_acceptance'],'not_evaluated')
            self.assertIsNone(summary['quality_score']);self.assertIsNone(summary['end_to_end_latency_ms'])
            self.assertFalse(summary['candidate_integrated_into_worker'])
            rows=[json.loads(line) for line in (destination/'measurements.jsonl').read_text().splitlines()]
            self.assertEqual(sum(row['event']=='comparison' for row in rows),14)
            self.assertFalse(any(row.get('audio_generated') is True for row in rows))


if __name__=='__main__':unittest.main()
