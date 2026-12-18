"""A blocked evidence writer must never hold a native capture buffer.

Executes the retained SoundCard _record_chunk method with fake native buffers;
no Windows, microphones or human recordings are used.
"""
import ast
import hashlib
from pathlib import Path
import threading
import time
import unittest
import warnings

import numpy as np

from labs.voice_translation.endpoint_acceptance import WarningObserver
from labs.voice_translation.patch_soundcard_wasapi import ORIGINAL_SHA256


class CaptureWarningIOTests(unittest.TestCase):
    @staticmethod
    def installed_record_method():
        source = (Path(__file__).with_name('fixtures') / 'soundcard_0_4_6_mediafoundation.py.txt').read_bytes()
        if hashlib.sha256(source).hexdigest() != ORIGINAL_SHA256:
            raise RuntimeError('SoundCard fixture changed')
        module = ast.parse(source.decode())
        recorder = next(x for x in module.body if isinstance(x, ast.ClassDef) and x.name == '_Recorder')
        method = next(x for x in recorder.body if isinstance(x, ast.FunctionDef) and x.name == '_record_chunk')

        class FFI:
            NULL = None
            @staticmethod
            def buffer(data, count):
                return memoryview(data)[:count]

        class Flags:
            AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY = 1
            AUDCLNT_BUFFERFLAGS_SILENT = 2

        namespace = dict(numpy=np, time=time, warnings=warnings, SoundcardRuntimeWarning=RuntimeWarning,
                         _ffi=FFI(), _ole32=Flags())
        exec(compile(ast.Module(body=[method], type_ignores=[]), '<retained-SoundCard-record-chunk>', 'exec'), namespace)
        return namespace['_record_chunk']

    def test_slow_warning_writer_cannot_delay_native_release(self):
        write_entered, release_writer, capture_released, capture_finished = [threading.Event() for _ in range(4)]
        events, failures = [], []

        class SlowLog:
            def add(self, event, **fields):
                write_entered.set()
                if not release_writer.wait(2):
                    raise TimeoutError('synthetic writer gate')
                events.append((event, fields, threading.current_thread().name))

        samples = np.full((480, 2), .125, dtype=np.float32)
        class Native:
            channelmap, _is_first_frame = [0, 1], False
            def _capture_available_frames(self):
                return 480
            def _capture_buffer(self):
                return samples.tobytes(), 480, 1
            def _capture_release(self, count):
                if count != 480:
                    raise AssertionError('native release count changed')
                capture_released.set()

        record = self.installed_record_method()
        observer = WarningObserver(SlowLog())
        def capture():
            try:
                with observer.scope('incoming.endpoint_capture', 'record', read_sequence=7, requested_frames=960):
                    np.testing.assert_array_equal(record(Native()), samples.reshape(-1))
            except BaseException as error:
                failures.append(error)
            finally:
                capture_finished.set()

        with observer:
            thread = threading.Thread(target=capture, name='synthetic_native_capture')
            thread.start()
            try:
                self.assertTrue(write_entered.wait(1))
                self.assertFalse(release_writer.is_set())
                self.assertTrue(capture_released.wait(1))
                self.assertTrue(capture_finished.wait(1))
            finally:
                release_writer.set()
                thread.join(2)
        self.assertFalse(failures)
        self.assertEqual((observer.total, observer.discontinuities), (1, 1))
        self.assertEqual(events[0][2], 'warning_evidence_writer')
        self.assertEqual(events[0][1]['read_sequence'], 7)
        self.assertEqual(events[0][1]['owner_label'], 'incoming.endpoint_capture')
        self.assertGreaterEqual(events[0][1]['warning_log_queue_delay_ns'], 0)
        self.assertFalse(observer.writer_status()['writer_still_running'])
        self.assertEqual(observer.writer_status()['events_written'], 1)

    def test_warning_details_and_total_count_remain_bounded_and_explicit(self):
        class Log:
            def __init__(self):
                self.rows = []
            def add(self, event, **fields):
                self.rows.append(fields)
        log = Log()
        with WarningObserver(log) as observer:
            for index in range(300):
                with observer.scope('outgoing.input', 'record', read_sequence=index, requested_frames=960):
                    warnings.warn('data discontinuity in recording', RuntimeWarning)
        self.assertEqual((observer.total, observer.discontinuities), (300, 300))
        self.assertEqual(len(observer.snapshot()), 256)
        self.assertEqual(len(log.rows), 256)
        self.assertEqual(observer.writer_status()['queued_events_dropped'], 0)
        self.assertIsNone(observer.writer_status()['writer_error_type'])

    def test_writer_failure_is_observable_and_does_not_remove_warning_details(self):
        class FailedLog:
            def add(self, *_args, **_kwargs):
                raise OSError('synthetic evidence sink failure')
        with WarningObserver(FailedLog()) as observer:
            warnings.warn('data discontinuity in recording', RuntimeWarning)
        self.assertEqual(observer.total, 1)
        self.assertEqual(len(observer.snapshot()), 1)
        self.assertEqual(observer.writer_status()['events_written'], 0)
        self.assertEqual(observer.writer_status()['writer_error_type'], 'OSError')


if __name__ == '__main__':
    unittest.main()
