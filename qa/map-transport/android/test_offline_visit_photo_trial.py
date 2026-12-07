from io import BytesIO
import unittest
from hashlib import sha256
from unittest.mock import patch

from PIL import Image

from offline_visit_photo_trial import PHOTO, REGION, verify_dwell, write_fixture_photo


def report():
    times = (0, 60_000, 120_000, 180_000, 240_000, 297_000, 300_000)
    return {
        'phase': 'confirmed',
        'observed': [{'timestamp': timestamp, 'visits': int(timestamp == times[-1])}
                     for timestamp in times],
        'visit': {'regionId': REGION, 'source': 'gps',
                  'startedAt': times[0], 'confirmedAt': times[-1]},
    }


class OfflineVisitPhotoTrialTest(unittest.TestCase):
    def test_synthetic_photo_is_a_decodable_local_png(self):
        with Image.open(BytesIO(PHOTO)) as image:
            self.assertEqual(image.size, (96, 96))
            self.assertEqual(image.format, 'PNG')
            image.verify()

    def test_owned_guest_upload_reads_only_the_fixture_length(self):
        with patch('offline_visit_photo_trial.guest_command',
                   return_value=sha256(PHOTO).hexdigest().encode() + b'  qa-offline-photo.png') as send:
            write_fixture_photo('owned-key')
        self.assertIn(f'head -c {len(PHOTO)}', send.call_args.args[-1])
        self.assertEqual(send.call_args.kwargs['input_data'], PHOTO)

    def test_dwell_requires_one_real_product_confirmation_at_five_minutes(self):
        result = report()
        self.assertEqual(verify_dwell(result), result)
        for change in ('early', 'gap', 'source'):
            result = report()
            if change == 'early':
                result['observed'][-2]['visits'] = 1
            elif change == 'gap':
                result['observed'][1]['timestamp'] = 1
                result['observed'][2]['timestamp'] = 120_002
            else:
                result['visit']['source'] = 'development'
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, 'five minutes'):
                verify_dwell(result)
