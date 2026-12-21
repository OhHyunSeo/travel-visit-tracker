import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

from PIL import Image, ImageDraw

from south_screen_observation import capture_early_frame, compare_early_frame
from verify_device_capture import PNG_LIMIT, RASTER_TILE_RGB


class SouthScreenObservationTests(unittest.TestCase):
    def test_captures_one_read_only_frame_and_waits_until_the_existing_deadline(self):
        command = Mock(return_value=b'fixture frame')
        with TemporaryDirectory() as scratch:
            root = Path(scratch)
            with patch('south_screen_observation.time.monotonic', side_effect=[0, .01, .42, .44]), \
                    patch('south_screen_observation.time.sleep') as wait:
                capture_early_frame(command, root, .75)
            command.assert_called_once_with(PNG_LIMIT, 'exec-out', 'screencap', '-p', timeout=.75)
            self.assertAlmostEqual(wait.call_args.args[0], .31)
            self.assertEqual((root/'early-screen.png').read_bytes(), b'fixture frame')
            timing = json.loads((root/'early-screen-timing.json').read_text())
            self.assertEqual(timing['readEndSecondsAfterSwipeReturn'], .42)

    def test_measures_matched_uncovered_seam_columns(self):
        with TemporaryDirectory() as scratch:
            root = Path(scratch)
            (root/'after-passive').mkdir()
            for path, boundary in ((root/'early-screen.png', 580), (root/'after-passive/screen.png', 560)):
                image = Image.new('RGB', (720, 1280), RASTER_TILE_RGB)
                painter = ImageDraw.Draw(image)
                painter.rectangle((0, boundary, 719, 1279), fill=(52, 121, 206))
                painter.rectangle((200, 530, 240, 610), fill=(0, 0, 0))
                image.save(path)
            (root/'early-screen-timing.json').write_text(json.dumps({
                'requestSecondsAfterSwipeReturn': .01, 'readEndSecondsAfterSwipeReturn': .42}))
            result = compare_early_frame(root, .75)
        self.assertEqual(result['status'], 'measured')
        self.assertGreaterEqual(result['matchedColumns'], 3)
        self.assertEqual(result['seamShiftRangePixels'], [-20, -20])
        self.assertEqual(result['seamShiftMedianPixels'], -20)

    def test_keeps_delayed_frame_out_of_the_diagnostic(self):
        with TemporaryDirectory() as scratch:
            root = Path(scratch)
            (root/'early-screen-timing.json').write_text(json.dumps({
                'requestSecondsAfterSwipeReturn': .01, 'readEndSecondsAfterSwipeReturn': .76}))
            result = compare_early_frame(root, .75)
        self.assertEqual(result['status'], 'outside-window')
        self.assertNotIn('seamShiftMedianPixels', result)
