"""Optional per-owner MMCSS Audio A/B and bounded WASAPI observations.

No device is opened on import. Disabled registration never loads avrt.dll.
Only the calling audio owner is registered/reverted; no process priority,
registry, timer-resolution, buffer or device-format setting is changed.
"""
from __future__ import annotations

from contextlib import contextmanager
import copy
import ctypes
import math
import os
import threading
import time


class MMCSSRegistrationError(RuntimeError):
    pass


class _WindowsMMCSS:
    def __init__(self):
        if os.name != 'nt':
            raise OSError('MMCSS requires Windows')
        # Restrict the DLL lookup to the Windows system directory.
        self.library = ctypes.WinDLL('avrt.dll', use_last_error=True, winmode=0x800)
        self.set = self.library.AvSetMmThreadCharacteristicsW
        self.set.argtypes = [ctypes.c_wchar_p, ctypes.POINTER(ctypes.c_uint32)]
        self.set.restype = ctypes.c_void_p
        self.revert = self.library.AvRevertMmThreadCharacteristics
        self.revert.argtypes = [ctypes.c_void_p]
        self.revert.restype = ctypes.c_int32

    def register_audio(self):
        index = ctypes.c_uint32(0)
        ctypes.set_last_error(0)
        handle = self.set('Audio', ctypes.byref(index))
        if not handle:
            raise ctypes.WinError(ctypes.get_last_error())
        return handle, int(index.value)

    def unregister(self, handle):
        ctypes.set_last_error(0)
        if not self.revert(handle):
            raise ctypes.WinError(ctypes.get_last_error())


class MMCSSAudio:
    """One context, one native owner; a registration failure never falls back."""
    def __init__(self, enabled=False, *, api_factory=None):
        if type(enabled) is not bool:
            raise TypeError('MMCSS selection must be boolean')
        self.enabled, self.api_factory = enabled, api_factory or _WindowsMMCSS
        self.api = self.handle = None
        self.row = {'registration_requested': enabled, 'task': 'Audio' if enabled else None,
                    'native_tid': None, 'registered': False, 'task_index': None,
                    'registration_error_type': None, 'registration_error_code': None,
                    'reverted': None, 'revert_native_tid': None,
                    'revert_error_type': None, 'revert_error_code': None,
                    'prior_thread_policy_observed': False}

    def snapshot(self):
        return dict(self.row)

    @staticmethod
    def error_code(error):
        code = getattr(error, 'winerror', None)
        return code if code is not None else getattr(error, 'errno', None)

    def __enter__(self):
        if self.row['native_tid'] is not None:
            raise RuntimeError('MMCSS context cannot be reused')
        self.row['native_tid'] = threading.get_native_id()
        if self.enabled:
            try:
                self.api = self.api_factory()
                self.handle, index = self.api.register_audio()
                if not self.handle:
                    raise OSError('MMCSS returned no task handle')
                self.row.update(registered=True, task_index=index)
            except Exception as error:
                self.row.update(registration_error_type=type(error).__name__,
                                registration_error_code=self.error_code(error))
                raise MMCSSRegistrationError('MMCSS Audio registration failed') from None
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        if threading.get_native_id() != self.row['native_tid']:
            raise RuntimeError('MMCSS must be reverted by its original native thread')
        if self.handle is not None:
            self.row['revert_native_tid'] = threading.get_native_id()
            try:
                self.api.unregister(self.handle)
                self.row['reverted'] = True
                self.handle = None
            except Exception as error:
                self.row.update(reverted=False, revert_error_type=type(error).__name__,
                                revert_error_code=self.error_code(error))
                if exc_type is None:
                    raise MMCSSRegistrationError('MMCSS Audio revert failed') from None
        return False


def native_parameters(native, kind, rate, requested_frames):
    """One owner-thread snapshot after Start; capture padding is not backlog."""
    actual = int(native.buffersize)
    default_period, minimum_period = map(float, native.deviceperiod)
    padding = int(native.currentpadding)
    if (kind not in ('capture', 'render') or actual <= 0 or rate <= 0
            or not 0 <= padding <= actual or not math.isfinite(default_period)
            or not math.isfinite(minimum_period) or default_period <= 0 or minimum_period < 0):
        raise ValueError('invalid native WASAPI parameters')
    return {'sample_rate': rate, 'channels': 2, 'shared_mode': True,
            'requested_buffer_frames': requested_frames,
            'requested_buffer_duration_ms': requested_frames / rate * 1000,
            'actual_buffer_frames': actual, 'actual_buffer_capacity_ms': actual / rate * 1000,
            'default_device_period_ms': default_period * 1000,
            'minimum_device_period_ms': minimum_period * 1000,
            'minimum_period_is_exclusive_mode_parameter': True,
            'padding_frames_at_snapshot': padding,
            'padding_semantics': 'queued_render_frames' if kind == 'render' else 'next_capture_packet_frames',
            'writable_render_frames_at_snapshot': actual - padding if kind == 'render' else None,
            'capture_backlog_frames': None, 'capture_headroom_frames': None,
            'snapshot_phase': 'after_native_start_before_first_read_or_play',
            'snapshot_is_not_latency_or_minimum_runtime_headroom': True,
            'native_format_or_buffer_changed_by_probe': False}


class _NativeLifecycle:
    def __init__(self, native, row):
        self.native, self.row = native, row

    def __enter__(self):
        value = self.native.__enter__()
        self.row['device_opened'] = True
        return value

    def __exit__(self, *exc):
        value = self.native.__exit__(*exc)
        self.row['device_closed'] = True
        return value


class _NativeCalls:
    """Bounded in-memory call timing; no file, log, queue or COM call per block."""
    def __init__(self, native, owner, row):
        self.native, self.owner, self.row = native, owner, row
        self.previous_returned = None
        row.update(calls=0, failed_calls=0, first_call_started_ns=None, last_call_returned_ns=None,
                   max_call_duration_ns=0, max_call_duration_sequence=None,
                   max_return_interval_ns=0, max_return_interval_sequence=None,
                   max_between_calls_ns=0, max_between_calls_sequence=None,
                   clock='same-process perf_counter_ns', device_position_observed=False)

    def _call(self, operation, *args, **kwargs):
        if threading.get_native_id() != self.owner:
            raise RuntimeError('native audio call moved to another thread')
        started = time.perf_counter_ns()
        sequence = self.row['calls']
        if sequence == 0:
            self.row['first_call_started_ns'] = started
        if self.previous_returned is not None:
            between = started - self.previous_returned
            if between > self.row['max_between_calls_ns']:
                self.row.update(max_between_calls_ns=between, max_between_calls_sequence=sequence)
        try:
            return getattr(self.native, operation)(*args, **kwargs)
        except BaseException:
            self.row['failed_calls'] += 1
            raise
        finally:
            returned = time.perf_counter_ns()
            duration = returned - started
            if duration > self.row['max_call_duration_ns']:
                self.row.update(max_call_duration_ns=duration, max_call_duration_sequence=sequence)
            if self.previous_returned is not None and returned - self.previous_returned > self.row['max_return_interval_ns']:
                self.row.update(max_return_interval_ns=returned - self.previous_returned,
                                max_return_interval_sequence=sequence)
            self.row.update(calls=sequence + 1, last_call_returned_ns=returned)
            self.previous_returned = returned

    def record(self, numframes):
        return self._call('record', numframes=numframes)

    def play(self, samples):
        return self._call('play', samples)


class WasapiThreadProbe:
    """Identical telemetry in A/B; only explicit MMCSS registration differs."""
    def __init__(self, mmcss_audio=False, *, api_factory=None, max_contexts=128):
        if type(mmcss_audio) is not bool or type(max_contexts) is not int or not 1 <= max_contexts <= 128:
            raise ValueError('invalid audio observation selection/bound')
        self.enabled, self.api_factory, self.maximum = mmcss_audio, api_factory, max_contexts
        self.lock, self.rows, self.dropped = threading.Lock(), [], 0

    @contextmanager
    def stream(self, factory, *, kind, rate, requested_frames):
        row = {'kind': kind, 'native_tid': threading.get_native_id(),
               'thread_name': threading.current_thread().name, 'created_perf_counter_ns': time.perf_counter_ns(),
               'lifecycle_complete': False, 'device_opened': False, 'device_closed': False,
               'error_type': None, 'call_timing': {}}
        with self.lock:
            if len(self.rows) >= self.maximum:
                self.dropped += 1
                raise RuntimeError('audio context observation bound exceeded')
            index = len(self.rows)
            row['context_sequence'] = index
            self.rows.append(copy.deepcopy(row))
        policy = MMCSSAudio(self.enabled, api_factory=self.api_factory)
        try:
            with policy:
                with _NativeLifecycle(factory(), row) as native:
                    row['native_parameters'] = native_parameters(native, kind, rate, requested_frames)
                    yield _NativeCalls(native, row['native_tid'], row['call_timing'])
        except BaseException as error:
            row['error_type'] = type(error).__name__
            raise
        finally:
            row.update(mmcss=policy.snapshot(), lifecycle_complete=True,
                       finished_perf_counter_ns=time.perf_counter_ns(),
                       finished_native_tid=threading.get_native_id())
            with self.lock:
                self.rows[index] = copy.deepcopy(row)

    def snapshot(self):
        with self.lock:
            rows, dropped = copy.deepcopy(self.rows), self.dropped
        failed = [row['context_sequence'] for row in rows if not row['lifecycle_complete']
                  or row['error_type'] is not None or not row['device_opened'] or not row['device_closed']
                  or (self.enabled and (not row.get('mmcss', {}).get('registered')
                                        or row.get('mmcss', {}).get('reverted') is not True))]
        return {'mmcss_audio_requested': self.enabled, 'contexts': rows,
                'contexts_refused_at_bound': dropped, 'failed_or_incomplete_contexts': failed,
                'requested_policy_and_cleanup_observed': not failed and not dropped and bool(rows),
                'audio_quality_or_causality_proven': False}
