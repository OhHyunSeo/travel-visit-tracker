from contextlib import contextmanager
from decimal import Decimal
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from pause_resume_trial import (arm_download, held_connection, ready_without_download, settings_pause_timeline,
                                stop_command_interval)


def trace(*events):
    return '\n'.join(f'RELAY_TRACE epochMs=123 connection={connection} event={event}'
                     for connection, event in events).encode()


class HeldConnectionEvidenceTest(unittest.TestCase):
    initial = ((1, 'accepted'), (2, 'accepted'), (3, 'accepted'),
               (1, 'completed'), (3, 'completed'))

    def test_a_single_held_connection_ended_from_the_app_side(self):
        for event in ('client-read-eof', 'client-read-failed'):
            with self.subTest(event=event):
                evidence = trace(*self.initial, (2, event), (2, 'relay-close-upstream'))
                self.assertEqual(held_connection(evidence), (2, Decimal('0.123')))

    def test_server_eof_and_relay_cleanup_are_not_app_cancellation_evidence(self):
        for event in ('upstream-read-eof', 'relay-close-upstream', 'relay-close-client'):
            with self.subTest(event=event):
                evidence = trace(*self.initial, (2, event), (2, 'client-read-failed'))
                self.assertIsNone(held_connection(evidence))

    def test_another_unfinished_connection_leaves_the_held_path_ambiguous(self):
        evidence = trace(*self.initial[:-1], (2, 'client-read-eof'))
        self.assertIsNone(held_connection(evidence))


class DownloadReadinessTest(unittest.TestCase):
    def check_flow(self, failure=None):
        events = []

        def step(name):
            events.append(name)
            if name == failure:
                raise ValueError(name)
            return name

        @contextmanager
        def server():
            step('https')
            try:
                yield
            finally:
                step('https-close')

        def run():
            with arm_download(lambda: step('app'), server(), lambda: step('relay'), lambda: step('start')) as relay:
                self.assertEqual(relay, 'relay')
                step('observe')

        if failure:
            with self.assertRaisesRegex(ValueError, failure):
                run()
        else:
            run()
        return events

    def test_waits_for_app_https_and_relay_before_sending_start(self):
        self.assertEqual(self.check_flow(), ['app', 'https', 'relay', 'start', 'observe', 'https-close'])

    def test_readiness_failure_does_not_send_start(self):
        for failed, expected in (('app', ['app']), ('https', ['app', 'https']),
                                 ('relay', ['app', 'https', 'relay', 'https-close'])):
            with self.subTest(failed=failed):
                self.assertEqual(self.check_flow(failed), expected)

    def test_rejects_an_early_transport_call(self):
        ready = b'1.003 2 3 I TripMapRnFixture: RECOVERY_REPORT calls=0 json={"phase":"ready"}\n'
        transport = b'1.004 2 3 I TripProductMapQa: TRANSPORT_CALL\n'
        self.assertFalse(ready_without_download(b''))
        self.assertTrue(ready_without_download(ready))
        with self.assertRaisesRegex(ValueError, 'before the host command'):
            ready_without_download(ready + transport)


class SettingsTimelineTest(unittest.TestCase):
    def test_brackets_input_and_aligns_https_with_guest_events(self):
        with TemporaryDirectory() as root:
            directory = Path(root)
            logs = {
                'before-resume-app.log':
                    '100.001 2 3 I TripMapRnFixture: RECOVERY_REPORT calls=3 json={"phase":"before-pause","tiles":1}\n'
                    '100.004 2 3 I TripMapRnFixture: RECOVERY_REPORT calls=3 json={"phase":"paused","state":"inactive"}\n',
                'settings-stop-command.log': '100.002\n100.005\nexit=0\n',
                'before-resume-relay-trace.log': 'RELAY_TRACE epochMs=100003 connection=3 event=client-read-eof\n',
                'before-resume-server-trace.log': 'SERVER_TRACE epochMs=102000 event=request path=/resource/tile/9_438_197\n',
                'trace-clock.json': '{"guestUnixSeconds":"100","hostBeforeUnixNs":101998000000,"hostAfterUnixNs":102002000000}',
            }
            for name, contents in logs.items():
                (directory / name).write_text(contents)
            report = settings_pause_timeline(directory)
            self.assertEqual(report['httpsClockSampleHalfWindowMs'], 2)
            self.assertEqual(report['stopCommand']['exitCode'], 0)
            self.assertEqual([(event['event'], event['guestEpochNs']) for event in report['events']], [
                ('request', 100000000000), ('before-pause', 100001000000), ('stop-start', 100002000000),
                ('client-read-eof', 100003000000), ('paused', 100004000000), ('stop-finish', 100005000000),
            ])

    def test_partial_evidence_leaves_input_and_clock_unknown(self):
        with TemporaryDirectory() as root:
            directory = Path(root)
            (directory / 'before-resume-app.log').write_text(
                '100.001 2 3 I TripMapRnFixture: RECOVERY_REPORT calls=3 json={"phase":"error","error":"timeout"}\n')
            report = settings_pause_timeline(directory)
            self.assertIsNone(report['stopCommand'])
            self.assertIsNone(report['httpsClockSampleHalfWindowMs'])
            self.assertEqual(report['events'][0]['error'], 'timeout')
        self.assertIsNone(stop_command_interval('100.002\n100.001\nexit=0'))
        self.assertEqual(stop_command_interval('100.001\n100.002\nexit=1')['exitCode'], 1)
