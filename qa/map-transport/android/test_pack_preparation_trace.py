import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from pack_preparation_trace import timeline


class PackPreparationTraceTests(unittest.TestCase):
    def test_adjusts_guest_times_and_keeps_generic_calls_unlabelled(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            (root/'trace-clock.json').write_text(json.dumps({
                'hostBeforeUnixNs':101_998_000_000, 'hostAfterUnixNs':102_002_000_000,
                'guestUnixSeconds':'100.000000000'}))
            (root/'app-transport-trace.log').write_text(
                ' 100.020  311  312 I TripProductMapQa: TRANSPORT_CALL\n'
                ' 100.040  311  312 W Mbgl: request https://127.0.0.1/ resource ignored\n')
            (root/'relay-connection-trace.log').write_text(
                'RELAY_TRACE epochMs=100050 connection=2 event=accepted\n')
            (root/'server-request-trace.log').write_text(
                'SERVER_TRACE epochMs=102030 event=request path=/resource/tile/9_438_197\n'
                'SERVER_TRACE epochMs=102040 event=request path=/resource/tile/9_438_197-extra\n')
            result = timeline(root)
        self.assertEqual(result['clockSampleHalfWindowMs'], 2)
        self.assertEqual([event['hostEpochMs'] for event in result['events']], [102020, 102030, 102050])
        app, server, relay = result['events']
        self.assertNotIn('path', app)
        self.assertEqual(server['path'], '/resource/tile/9_438_197')
        self.assertEqual(relay['connection'], 2)

    def test_relay_close_order_uses_guest_sequence_without_guessing_from_clock(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            (root/'trace-clock.json').write_text(json.dumps({
                'hostBeforeUnixNs':100_000_000_000, 'hostAfterUnixNs':100_000_000_000,
                'guestUnixSeconds':'100.000000000'}))
            (root/'relay-connection-trace.log').write_text(
                'RELAY_TRACE epochMs=100050 connection=1 event=upstream-read-failed bytes=0 seq=4 monoNs=104\n'
                'RELAY_TRACE epochMs=100050 connection=1 event=relay-close-upstream seq=3 monoNs=103\n'
                'RELAY_TRACE epochMs=100050 connection=1 event=client-read-failed bytes=527 lastWriteNs=99 seq=2 monoNs=102\n'
                'RELAY_TRACE epochMs=100050 connection=2 event=relay-close-client seq=5 monoNs=105\n'
                'RELAY_TRACE epochMs=100050 connection=2 event=client-read-failed bytes=0 seq=6 monoNs=106\n')
            first, second = timeline(root)['firstRelayReadEnd']
        self.assertEqual((first['event'], first['bytes'], first['lastWriteNs']), ('client-read-failed', 527, 99))
        self.assertTrue(first['beforeRelayClose'])
        self.assertFalse(second['beforeRelayClose'])
