"""Phrase-first scheduling: deterministic model doubles, not neural quality evidence."""
import unittest
from unittest import mock
import numpy as np
from labs.voice_translation.audio import PCMFrame, encode_pcm
from labs.voice_translation.streaming_asr import LocalAgreementContext, Hypothesis, Word
from labs.voice_translation.backends import Pipeline
from labs.voice_translation.segment_control import build_segment_control

RATE=16000

def packet(start_s, duration, sequence, level=.1):
    start=round(start_s*RATE)
    return PCMFrame(encode_pcm(np.full(round(duration*RATE),level,np.float32)),RATE,1,sequence,100+start/RATE,start)

def vad(audio):
    # deterministic exact speech intervals; tests orchestration, not VAD quality.
    voiced=np.abs(audio)>.01
    edges=np.diff(np.pad(voiced.astype(np.int8),(1,1)))
    return [{'start':int(a),'end':int(b)} for a,b in zip(np.flatnonzero(edges==1),np.flatnonzero(edges==-1))]

def hyp(*words, language='ru'):
    return Hypothesis(language,tuple(Word(*w) for w in words))

def words_at(offset=0):
    return (('Совещание',offset+.1,offset+.5),(' начнётся',offset+.55,offset+.95),
            (' завтра',offset+1.,offset+1.4),(' в',offset+1.41,offset+1.55),
            (' девять.',offset+1.6,offset+1.95))

def meeting_decoder(audio,language):
    # Prefix-only guesses change until sufficient source is available.
    words=words_at()
    return hyp(*(w for w in words if w[2]<=len(audio)/RATE))

class PhraseFirstTests(unittest.TestCase):
    def test_complete_short_phrase_is_one_decode_and_one_mt_request(self):
        decoder=mock.Mock(side_effect=meeting_decoder)
        context=LocalAgreementContext(phrase_wait_seconds=3.2,endpoint_silence_seconds=.4)
        # Exercise the real production prepare() method with only native model
        # calls replaced; MT receives the full recognized text, not fragments.
        pipe=Pipeline.__new__(Pipeline)
        pipe.tts={'en':object()}
        pipe.mt={'ru:en':mock.Mock()}
        pipe.mt['ru:en'].translate.return_value='The meeting starts at nine tomorrow.'
        pipe.asr=mock.Mock()
        pipe.asr.languages={'ru','en','uk'}
        pipe.asr.transcribe_incremental.side_effect=lambda c,f,l,final:c.process(f,l,decoder,vad,final=final)
        results=[]
        for i,(start,duration,level) in enumerate([(0,.6,.1),(.6,.6,.1),(1.2,.6,.1),(1.8,.2,.1),(2.,.6,0)]):
            r=pipe.prepare(packet(start,duration,i,level),'ru','en',context)
            if r is not None: results.append(r)
        self.assertEqual(len(results),1)
        self.assertEqual(decoder.call_count,1)
        pipe.mt['ru:en'].translate.assert_called_once_with('Совещание начнётся завтра в девять.')
        result=results[0]
        frame=result['_source_frame']
        self.assertEqual(frame.source_start_frame,0)
        self.assertEqual(frame.frames,round(1.95*RATE))
        self.assertEqual(result['asr_stream']['confirmation'],'vad_endpoint')
        wire=build_segment_control('incoming',0,frame,result)
        self.assertEqual(wire['asr_stream']['phrase_wait_seconds'],3.2)
        self.assertFalse(wire['asr_stream']['phrase_prefix_fallback'])
        self.assertEqual(wire['translated_text'],'The meeting starts at nine tomorrow.')

    def test_explicit_final_drains_short_phrase_only_once(self):
        c=LocalAgreementContext(phrase_wait_seconds=3.2)
        decode=mock.Mock(side_effect=meeting_decoder)
        self.assertIsNone(c.process(packet(0,1,0),'ru',decode,vad))
        self.assertIsNone(c.process(packet(1,1,1),'ru',decode,vad))
        result=c.process(None,'ru',decode,vad,final=True)
        self.assertEqual(result.text,'Совещание начнётся завтра в девять.')
        self.assertEqual(decode.call_count,1)
        self.assertIsNone(c.process(None,'ru',decode,vad,final=True))
        self.assertEqual(decode.call_count,1)

    def test_long_speech_switches_to_stable_prefix_and_resets_at_pause(self):
        c=LocalAgreementContext(phrase_wait_seconds=2.5,endpoint_silence_seconds=.4)
        # A 4s utterance with several confirmed words.
        wordlist=(('One',.1,.4),(' two',.45,.8),(' three',.85,1.2),(' four',1.25,1.7),
                  (' five',1.8,2.2),(' six',2.35,2.7),(' seven',2.8,3.1),(' eight.',3.2,3.7))
        dec=mock.Mock(side_effect=lambda a,l:hyp(*(w for w in wordlist if w[2]<=len(a)/RATE),language='en'))
        for i in range(2):
            self.assertIsNone(c.process(packet(i,1,i),'en',dec,vad))
        self.assertEqual(dec.call_count,0)
        self.assertIsNone(c.process(packet(2,1,2),'en',dec,vad))
        prefix=c.process(packet(3,1,3),'en',dec,vad)
        self.assertIsNotNone(prefix)
        self.assertEqual(prefix.diagnostics['confirmation'],'two_distinct_audio_updates')
        self.assertTrue(prefix.diagnostics['phrase_prefix_fallback'])
        tail=c.process(packet(4,.6,4,0),'en',dec,vad)
        self.assertIsNotNone(tail)
        self.assertIn('eight.',tail.text)
        self.assertFalse(tail.diagnostics['phrase_prefix_fallback'])
        self.assertFalse(c._phrase_prefix_mode)

    def test_old_voice_does_not_force_next_phrase_or_repeated_decode(self):
        c=LocalAgreementContext(phrase_wait_seconds=2.5,endpoint_silence_seconds=.4)
        dec=mock.Mock(side_effect=[hyp(*words_at()),hyp(*words_at(),(' Хорошо.',3.1,3.5))])
        self.assertIsNone(c.process(packet(0,2.,0),'ru',dec,vad))
        first=c.process(packet(2,.6,1,0),'ru',dec,vad)
        self.assertEqual(first.text,'Совещание начнётся завтра в девять.')
        self.assertIsNone(c.process(packet(2.6,.4,2,0),'ru',dec,vad))
        self.assertEqual(dec.call_count,1)
        self.assertIsNone(c.process(packet(3.,.6,3),'ru',dec,vad))
        self.assertTrue(c.last_diagnostics['waiting_for_phrase'])
        self.assertEqual(dec.call_count,1)
        second=c.process(packet(3.6,.6,4,0),'ru',dec,vad)
        self.assertEqual(second.text,'Хорошо.')
        self.assertEqual(dec.call_count,2)
        self.assertEqual(second.frame.source_start_frame,first.frame.source_start_frame+first.frame.frames)

    def test_later_vad_recovery_does_not_discard_retained_speech(self):
        c=LocalAgreementContext(phrase_wait_seconds=3.2,endpoint_silence_seconds=.4)
        dec=mock.Mock(return_value=hyp(('Да.',.1,.7)))
        detector=mock.Mock(side_effect=[[],[{'start':0,'end':round(.8*RATE)}]])
        self.assertIsNone(c.process(packet(0,1.,0),'ru',dec,detector))
        result=c.process(packet(1.,.6,1,0),'ru',dec,detector)
        self.assertEqual(result.text,'Да.')
        self.assertEqual(result.frame.source_start_frame,0)
        self.assertEqual(dec.call_count,1)

    def test_decoder_exception_before_endpoint_commit_can_retry_same_audio(self):
        c=LocalAgreementContext(phrase_wait_seconds=3.2,endpoint_silence_seconds=.4)
        dec=mock.Mock(side_effect=[RuntimeError('transient decoder failure'),hyp(('Да.',.1,.7))])
        self.assertIsNone(c.process(packet(0,1.,0),'ru',dec,vad))
        with self.assertRaises(RuntimeError):
            c.process(packet(1.,.6,1,0),'ru',dec,vad)
        result=c.process(None,'ru',dec,vad,final=True)
        self.assertEqual(result.text,'Да.')
        self.assertEqual(dec.call_count,2)
        self.assertIsNone(c.process(None,'ru',dec,vad,final=True))

    def test_empty_endpoint_can_recover_on_next_fresh_update(self):
        c=LocalAgreementContext(phrase_wait_seconds=3.2,endpoint_silence_seconds=.4)
        dec=mock.Mock(side_effect=[hyp(),hyp(('Да.',.1,.7))])
        self.assertIsNone(c.process(packet(0,1.,0),'ru',dec,vad))
        self.assertIsNone(c.process(packet(1.,.6,1,0),'ru',dec,vad))
        self.assertTrue(c.last_diagnostics['unrecognized_phrase_endpoint'])
        result=c.process(packet(1.6,.6,2,0),'ru',dec,vad)
        self.assertEqual(result.text,'Да.')
        self.assertEqual(dec.call_count,2)
        self.assertIsNone(c.process(packet(2.2,.6,3,0),'ru',dec,vad))
        self.assertEqual(dec.call_count,2)

    def test_bounds_and_legacy_mode(self):
        for x in (True,-1,.5,4.1,float('nan')):
            with self.assertRaises(ValueError): LocalAgreementContext(phrase_wait_seconds=x)
        with self.assertRaises(ValueError): LocalAgreementContext(max_context_seconds=3.,phrase_wait_seconds=2.)
        dec=mock.Mock(side_effect=meeting_decoder)
        c=LocalAgreementContext()
        c.process(packet(0,1,0),'ru',dec,vad)
        self.assertEqual(dec.call_count,1)

if __name__=='__main__':unittest.main()
