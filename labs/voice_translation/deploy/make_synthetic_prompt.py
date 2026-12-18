#!/usr/bin/env python3
"""Explicitly generate an approved stock Piper reference for the Cosy test.

This command accepts no input recording and makes no human-consent claim.
The operator must supply the authorization reference for this synthetic test
voice. It verifies the already provisioned pinned model/card/texts, synthesizes
locally on CPU, and records the actual WAV hash before writing its approval.
"""
from __future__ import annotations

import argparse
import importlib.metadata
import json
from pathlib import Path
import shutil

from . import fetch_runtime_models as models
from .. import tts_benchmark
from ..backends import PiperTTS


ROOT = Path('/opt/emergmesh-speech/r02')
VOICE_ID = 'en_US-ljspeech-high'
DEFAULT_TEXTS = Path(__file__).parents[1] / 'corpus/tts_fixed/manifest.json'


def build_records(out, voice, voice_files, text_manifest_sha, entries, result, operator_ref):
    artifact = result.get('artifact') or {}
    if result.get('status') != 'ok' or artifact.get('complete') is not True:
        raise ValueError('only a successfully generated complete WAV can be approved')
    if not 3 <= artifact['duration_seconds'] <= 15:
        raise ValueError('synthetic reference must contain 3..15 seconds')
    if not isinstance(operator_ref, str) or not 1 <= len(operator_ref.strip()) <= 500:
        raise ValueError('explicit operator authorization reference required')
    provenance = {
        'schema': 'emergmesh.synthetic-voice-provenance.v1',
        'generated_at_utc': models.utc(), 'origin': 'local_Piper_stock_voice_synthesis',
        'human_speaker_permission_claimed': False, 'external_input_audio_used': False,
        'fleurs_or_test_speaker_audio_used': False, 'operator_authorization_reference': operator_ref,
        'voice_id': voice['voice_id'], 'repository': voice['repo'], 'revision': voice['revision'],
        'repository_license': voice['repository_license'], 'dataset_license': voice['dataset_license'],
        'license_scope': voice['license_scope'], 'card_url': voice['card_url'],
        'voice_files': voice_files, 'text_manifest_sha256': text_manifest_sha,
        'texts': [{'id': e['id'], 'text': e['text'], 'sha256': e['sha256'], 'license': e['license']} for e in entries],
        'artifact': artifact, 'synthesis_measurement': result,
        'no_resampling_or_post_normalization_applied': True,
    }
    approval = {
        'schema': 'emergmesh.voice-approval.v1', 'basis': 'operator_owned_synthetic',
        'audio_sha256': artifact['sha256'], 'permission_ref': operator_ref,
        'voice_identity_allowed': True, 'human_speaker_permission_claimed': False,
        'scope': 'fixed_generated_stock_voice_for_CosyVoice_RU_EN_test_only',
        'source': 'provenance.json', 'incoming_speaker_identity_transfer': False,
    }
    return provenance, approval


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--operator-ref', required=True,
                        help='reference to the existing authorization for this fixed synthetic test voice')
    parser.add_argument('--out', type=Path, required=True, help='NEW directory under R02/prompts')
    parser.add_argument('--texts', type=Path, default=DEFAULT_TEXTS)
    args = parser.parse_args(argv)
    out = args.out.resolve()
    prompt_root = ROOT / 'prompts'
    if not out.is_relative_to(prompt_root) or out == prompt_root:
        parser.error('output must be a new directory inside /opt/emergmesh-speech/r02/prompts')
    out = models.safe_path(ROOT, str(out.relative_to(ROOT)))
    lock, lock_sha = models.load_lock(models.DEFAULT_LOCK)
    voice = lock['piper']['en']
    if (voice['voice_id'] != VOICE_ID or voice['dataset_license'] != 'public-domain'
            or voice['repo'] != 'rhasspy/piper-voices'):
        raise ValueError('only the reviewed public-domain-data LJ Speech stock voice is selected')
    for item in voice['files']:
        if not models.checked_file(models.ROOT, item):
            raise ValueError('provisioned voice/card integrity failed: ' + item['path'])
    text_sha, texts = tts_benchmark.load_texts(args.texts)
    chosen = [entry for entry in texts if entry['language'] == 'en']
    if len(chosen) != 3 or any(entry['license']['id'] != 'CC0-1.0' for entry in chosen):
        raise ValueError('expected the three fixed CC0 English control sentences')
    if not args.operator_ref.strip() or len(args.operator_ref) > 500:
        raise ValueError('invalid operator authorization reference')
    out.mkdir(parents=True, exist_ok=False)
    engine = PiperTTS({'backend': 'piper', 'model_path': str(models.ROOT/'piper/en/voice.onnx'),
                       'language': 'en', 'speaker_id': voice['speaker_id']})
    result = tts_benchmark.measure_tts(engine, {'text': ' '.join(e['text'] for e in chosen),
                                             'language': 'en'}, out/'reference.wav')
    models.atomic_json(out/'synthesis-measurement.json', result)
    provenance, approval = build_records(out, voice, voice['files'], text_sha, chosen, result, args.operator_ref)
    provenance['runtime_model_lock_sha256'] = lock_sha
    provenance['piper_tts_version'] = importlib.metadata.version('piper-tts')
    provenance['onnxruntime_version'] = importlib.metadata.version('onnxruntime')
    card = next(x for x in voice['files'] if x['path'].endswith('MODEL_CARD'))
    shutil.copyfile(models.safe_path(models.ROOT, card['destination']), out/'PIPER_MODEL_CARD')
    models.atomic_json(out/'provenance.json', provenance)
    approval['provenance_sha256'] = models.digest(out/'provenance.json')
    models.atomic_json(out/'approval.json', approval)
    config = {'backend': 'cosyvoice3', 'model_path': str(ROOT/'models/cosyvoice3'),
              'device_index': 0, 'voice_path': str(out/'reference.wav'),
              'voice_sha256': result['artifact']['sha256'], 'permission_ref': args.operator_ref,
              'voice_approval_file': str(out/'approval.json'),
              'voice_approval_sha256': models.digest(out/'approval.json')}
    models.atomic_json(out/'cosyvoice3-tts-config.json', config)
    models.emit('synthetic_reference_created', path=str(out/'reference.wav'),
                sha256=result['artifact']['sha256'], duration_seconds=result['artifact']['duration_seconds'],
                config=str(out/'cosyvoice3-tts-config.json'), human_consent_claimed=False)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
