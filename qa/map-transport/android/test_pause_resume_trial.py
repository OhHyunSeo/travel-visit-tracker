from contextlib import contextmanager
from decimal import Decimal
import unittest

from pause_resume_trial import arm_download, held_connection, ready_without_download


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
