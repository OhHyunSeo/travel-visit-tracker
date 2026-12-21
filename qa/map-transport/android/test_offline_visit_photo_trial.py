from io import BytesIO
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from hashlib import sha256
from unittest.mock import Mock, patch
from xml.etree import ElementTree

from PIL import Image

from offline_visit_photo_trial import (FIXTURE_PHOTO, PHOTO, REGION, choose_system_photo, matches_fixture_photo,
                                       run_offline_visit_photo, stage_photo, system_photo_locations, verify_dwell,
                                       write_fixture_photo)


def media_row(row_id, pending):
    return (f'Row: 0 _id={row_id}, _display_name={FIXTURE_PHOTO}, '
            f'mime_type=image/png, is_pending={pending}\n').encode()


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

    def test_media_registration_publishes_and_reads_back_the_exact_png(self):
        with TemporaryDirectory() as directory:
            capture = Path(directory)
            command = Mock(side_effect=[b'No result found.\n', b'', media_row(42, 1), b'',
                                        PHOTO, b'', media_row(42, 0), PHOTO])
            self.assertTrue(stage_photo(command, capture))
            self.assertEqual((capture / 'media-pending-query.log').read_bytes(), media_row(42, 1))
            self.assertEqual((capture / 'media-visible-query.log').read_bytes(), media_row(42, 0))
        calls = [call.args for call in command.call_args_list]
        self.assertEqual(calls[0][-2:], ('--extra', r'android\:query-arg-match-pending:i:1'))
        self.assertEqual(calls[2][-2:], ('--extra', r'android\:query-arg-match-pending:i:3'))
        self.assertNotIn('--extra', calls[6])
        self.assertEqual(calls[4], calls[7])
        self.assertEqual(calls[7][-1], 'content://media/external_primary/images/media/42')

    def test_media_registration_stops_for_existing_missing_or_replaced_rows(self):
        empty = b'No result found.\n'
        for responses in ([media_row(42, 1)], [empty, b'', empty],
                          [empty, b'', media_row(42, 1) * 2],
                          [empty, b'', media_row(42, 1), b'', b'wrong bytes'],
                          [empty, b'', media_row(42, 1), b'', PHOTO, b'', media_row(43, 0)],
                          [empty, b'', media_row(42, 1), b'', PHOTO, b'', media_row(42, 0), b'wrong bytes']):
            with self.subTest(responses=len(responses)), TemporaryDirectory() as directory:
                command = Mock(side_effect=responses)
                self.assertFalse(stage_photo(command, Path(directory)))
                self.assertEqual(command.call_count, len(responses))

    def test_required_system_picker_never_arms_a_fixture_after_registration_failure(self):
        with TemporaryDirectory() as directory, patch('offline_visit_photo_trial.require_server_closed'), \
                patch('offline_visit_photo_trial.write_fixture_photo'), \
                patch('offline_visit_photo_trial.stage_photo', return_value=False), \
                patch('offline_visit_photo_trial.mark') as mark:
            with self.assertRaisesRegex(ValueError, 'MediaStore publication'):
                run_offline_visit_photo(None, Mock(), Path(directory) / 'capture', None, 39443, '', 1,
                                        require_system_picker=True)
            self.assertEqual([call.args[-1] for call in mark.call_args_list], ['qa-offline-visit-photo'])

    def test_required_system_picker_never_falls_back_after_selection_failure(self):
        with TemporaryDirectory() as directory, patch('offline_visit_photo_trial.require_server_closed'), \
                patch('offline_visit_photo_trial.write_fixture_photo'), \
                patch('offline_visit_photo_trial.stage_photo', return_value=True), \
                patch('offline_visit_photo_trial.capture_app_report', return_value=2), \
                patch('offline_visit_photo_trial.dwell_report', return_value=report()), \
                patch('offline_visit_photo_trial.open_region'), patch('offline_visit_photo_trial.tap'), \
                patch('offline_visit_photo_trial.choose_system_photo', side_effect=ValueError('ambiguous')), \
                patch('offline_visit_photo_trial.mark') as mark:
            with self.assertRaisesRegex(ValueError, 'system picker selection failed'):
                run_offline_visit_photo(None, Mock(), Path(directory) / 'capture', None, 39443, '', 1,
                                        require_system_picker=True)
            self.assertEqual([call.args[-1] for call in mark.call_args_list], ['qa-offline-visit-photo'])

    def test_picker_location_requires_the_system_package_and_photo_label(self):
        xml = ElementTree.fromstring('''<hierarchy>
          <node package="com.google.android.providers.media.module" content-desc="Photo taken today" bounds="[0,0][80,60]" />
          <node package="app.trippainting.maptransportqa.rn" content-desc="Photo taken today" bounds="[0,0][30,30]" />
          <node package="com.google.android.providers.media.module" content-desc="Albums" bounds="[0,0][20,20]" />
        </hierarchy>''')
        self.assertEqual(system_photo_locations(xml), {(40, 30)})

    def test_picker_waits_for_one_result_and_preserves_only_the_final_tree(self):
        item = b'<node package="com.android.photopicker" content-desc="Photo taken today" bounds="[0,0][80,60]" />'
        final = b'<hierarchy>' + item + b'</hierarchy>'
        with TemporaryDirectory() as directory, patch('offline_visit_photo_trial.time.sleep'):
            command = Mock(side_effect=[b'', b'<hierarchy/>', b'', final, PHOTO, b''])
            choose_system_photo(command, Path(directory))
            self.assertEqual((Path(directory) / 'picker.xml').read_bytes(), final)
            taps = [call.args[-2:] for call in command.call_args_list if 'tap' in call.args]
            self.assertEqual(taps, [('40', '30')])

    def test_picker_rejects_ambiguous_results_without_tapping(self):
        item = b'<node package="com.android.photopicker" content-desc="Photo taken today" bounds="[0,0][80,60]" />'
        tree = b'<hierarchy>' + item + item.replace(b'[0,0][80,60]', b'[80,0][160,60]') + b'</hierarchy>'
        with TemporaryDirectory() as directory, patch('offline_visit_photo_trial.time.sleep'):
            command = Mock(side_effect=[b'', tree] * 4 + [PHOTO])
            with self.assertRaisesRegex(ValueError, 'exactly one'):
                choose_system_photo(command, Path(directory))
            self.assertFalse(any('tap' in call.args for call in command.call_args_list))

    def test_attached_image_matches_the_synthetic_pattern_after_conversion(self):
        jpeg = BytesIO()
        with Image.open(BytesIO(PHOTO)) as photo:
            photo.save(jpeg, format='JPEG', quality=85)
        self.assertTrue(matches_fixture_photo(PHOTO))
        self.assertTrue(matches_fixture_photo(jpeg.getvalue()))
        unrelated = BytesIO()
        Image.new('RGB', (96, 96), 'black').save(unrelated, format='PNG')
        self.assertFalse(matches_fixture_photo(unrelated.getvalue()))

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
