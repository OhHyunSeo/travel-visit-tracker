from decimal import Decimal
import unittest

from pause_resume_trial import held_connection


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
