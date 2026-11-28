import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from coarse_return_trial import (OBSERVATION, capture_coarse_return, coarse_return_plan,
                                 follow_up_candidate)
from row_pan_trial import midpoint_correction_plan
from row_return_trial import check_observed_gesture


class CoarseReturnObservationTests(unittest.TestCase):
    def test_old_gate_still_rejects_the_new_observation(self):
        self.assertNotEqual(coarse_return_plan(), midpoint_correction_plan())
        with self.assertRaisesRegex(ValueError, r'input \+189px'):
            check_observed_gesture(0, OBSERVATION['historicalErrorYPixels'], OBSERVATION['gesture'])

    def test_follow_up_requires_unchanged_final_gates_or_observed_fine_stage(self):
        entry = [0, OBSERVATION['historicalErrorYPixels']]
        tiles = {'top': {'start': 100, 'observed': 100, 'overlap': 80},
                 'bottom': {'start': 100, 'observed': 100, 'overlap': 80}}
        self.assertEqual(follow_up_candidate(entry, [0, 176], [0, 0], tiles), 'direct')
        tiles['bottom']['overlap'] = 79
        self.assertIsNone(follow_up_candidate(entry, [0, 176], [0, 0], tiles))
        self.assertEqual(follow_up_candidate(entry, [0, 170], [0, 0], tiles), 'existing-fine-stage')
        self.assertIsNone(follow_up_candidate(entry, [0, 169.5], [0, 0], tiles))
        self.assertIsNone(follow_up_candidate(entry, [0, 170], [0, .26], tiles))

    def test_capture_sends_one_fixed_swipe_only_after_entry_gate(self):
        metrics = {'dimensions': [720, 1280], 'topTileSamples': 1200, 'bottomTileSamples': 100}
        for eligible in (False, True):
            with self.subTest(eligible=eligible), tempfile.TemporaryDirectory() as path:
                root = Path(path)
                commands = []
                error_y = OBSERVATION['historicalErrorYPixels'] if eligible else -189
                with patch('coarse_return_trial.capture_settled', return_value=metrics), \
                        patch('coarse_return_trial.snapshot', return_value={'center': [128.5, 35]}), \
                        patch('coarse_return_trial.camera_error', return_value=[0, error_y]), \
                        patch('coarse_return_trial.require_foreground'), \
                        patch('coarse_return_trial.running_pid', return_value=700), \
                        patch('coarse_return_trial.time.sleep'), \
                        patch('coarse_return_trial.verify_coarse_return', return_value={}):
                    def command(*args):
                        commands.append(args)

                    if eligible:
                        capture_coarse_return(command, root, 'package', 'activity', 700, {'center': [128.5, 35]})
                    else:
                        with self.assertRaisesRegex(ValueError, 'outside its entry neighborhood'):
                            capture_coarse_return(command, root, 'package', 'activity', 700, {'center': [128.5, 35]})
                self.assertEqual(commands, [(512, 'shell', 'input', 'swipe', '360', '614', '360', '803', '500')] if eligible else [])
                self.assertFalse((root / 'pan-return').exists())
