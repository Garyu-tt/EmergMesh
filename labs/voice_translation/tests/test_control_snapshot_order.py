"""One independent loopback regression; no native devices/models are opened.

This regression reproduces the original client race and requires the corrected
capture/apply/send ordering. No Endpoint.start() call is made.
"""
import asyncio
import threading
import unittest
from unittest import mock

from labs.voice_translation.endpoint_control import EndpointController
from labs.voice_translation.tests import test_control_broker as fixtures


class SnapshotOrderTests(unittest.IsolatedAsyncioTestCase):
    async def test_old_periodic_snapshot_cannot_replace_acknowledged_new_mode(self):
        captured, release = threading.Event(), threading.Event()
        previous = {}

        class DelayedViewController(EndpointController):
            def __init__(self, *args, **kwargs):
                super().__init__(*args, **kwargs)
                self.view_calls = 0

            def view(self):
                state = super().view()
                self.view_calls += 1
                if self.view_calls == 2:
                    # The controller lock has been released. Emulate the thread
                    # being descheduled before its to_thread future completes.
                    previous.update(state)
                    captured.set()
                    if not release.wait(3):
                        raise RuntimeError('test_snapshot_release_missing')
                return state

        case = fixtures.BrokerTests(methodName='test_login_is_separate_and_does_not_open_or_resume_audio')
        await case.asyncSetUp()
        command_task = None
        try:
            with mock.patch('labs.voice_translation.control_agent.EndpointController', DelayedViewController):
                await case.login()
                await case.start_agent()
                async with asyncio.timeout(2):
                    while not captured.is_set():
                        await asyncio.sleep(.01)
                self.assertEqual(previous['routes']['incoming']['mode'], 'Muted')
                command = await case.command(mode='Original')
                command_task = asyncio.create_task(case.post(command))
                # The broken client can apply/send the new state while the
                # earlier periodic snapshot is still held by another thread.
                await asyncio.sleep(.05)
                release.set()
                status, response = await asyncio.wait_for(command_task, timeout=2)
                self.assertEqual(status, 200, response)
                await asyncio.sleep(.05)
                self.assertEqual(case.endpoint.routes['incoming'].session.mode, 'Original')
                self.assertEqual(case.broker.agent.state['routes']['incoming']['mode'], 'Original')
                self.assertNotEqual(case.broker.agent.state['view_id'], previous['view_id'])
        finally:
            release.set()
            if command_task is not None and not command_task.done():
                command_task.cancel()
                await asyncio.gather(command_task, return_exceptions=True)
            await case.asyncTearDown()


if __name__ == '__main__':
    unittest.main()
