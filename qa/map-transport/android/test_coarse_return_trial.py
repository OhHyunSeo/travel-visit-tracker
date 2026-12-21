import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from coarse_return_trial import (OBSERVATION, SOUTH_PREPARATION, capture_coarse_return, coarse_return_plan,
                                 fixed_return_check, follow_up_candidate, south_preparation_plan,
                                 south_prepared_coarse_plan, verify_south_preparation)
from row_pan_trial import midpoint_correction_plan
from row_return_trial import check_observed_gesture


class CoarseReturnObservationTests(unittest.TestCase):
    def test_south_observation_reads_passive_before_reassertion(self):
        self.assertNotEqual(south_preparation_plan(), coarse_return_plan())
        metric = {'dimensions': [720, 1280], 'topTileSamples': 100, 'bottomTileSamples': 500}
        with tempfile.TemporaryDirectory() as path:
            root = Path(path)
            trace = root/'south-preparation-observation'
            trace.mkdir()
            (trace/'gesture.json').write_text(json.dumps(SOUTH_PREPARATION['gesture']))
            start = {'center': [128.5, 38.39]}
            passive = {'center': [128.5, 38.29]}
            with patch('coarse_return_trial.verify_settling', return_value=metric) as settle, \
                    patch('coarse_return_trial.snapshot', side_effect=[start, passive, passive]):
                result = verify_south_preparation(root, start, 700)
            self.assertEqual([call.args[-1] for call in settle.call_args_list], ['saved', 'saved', 'zoom9'])
            self.assertLess(result['passiveScreenDelta'][1], -180)
            self.assertEqual(result['reassertScreenDelta'], [0, 0])
            (root/'coarse-return-observation').mkdir()
            with self.assertRaisesRegex(ValueError, 'separate from return input'):
                verify_south_preparation(root, start, 700)

    def test_old_gate_still_rejects_the_new_observation(self):
        self.assertNotEqual(coarse_return_plan(), midpoint_correction_plan())
        with self.assertRaisesRegex(ValueError, r'input \+189px'):
            check_observed_gesture(0, OBSERVATION['historicalErrorYPixels'], OBSERVATION['gesture'])

    def test_fixed_return_plan_preserves_exact_final_boundaries(self):
        plan = south_prepared_coarse_plan()
        self.assertEqual(plan['southPreparationObservation'], SOUTH_PREPARATION)
        self.assertEqual(plan['coarseObservation'], OBSERVATION)
        self.assertEqual(plan['fixedReturnAcceptance'], {'cameraTolerancePixels': 2, 'sampleOverlapPercent': 80})
        tiles = {'top': {'start': 100, 'observed': 99, 'overlap': 80},
                 'bottom': {'start': 98, 'observed': 100, 'overlap': 80}}
        self.assertTrue(fixed_return_check([2, -2], tiles)['passed'])
        self.assertFalse(fixed_return_check([0, -2.001], tiles)['cameraPassed'])
        tiles['bottom']['overlap'] = 79
        result = fixed_return_check([0, 0], tiles)
        self.assertFalse(result['passed'])
        self.assertEqual(result['tilesPassed'], {'top': True, 'bottom': False})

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
                        capture_coarse_return(command, root, 'package', 'activity', 700, {'center': [128.5, 35]},
                                              assess_final=True)
                    else:
                        with self.assertRaisesRegex(ValueError, 'outside its entry neighborhood'):
                            capture_coarse_return(command, root, 'package', 'activity', 700, {'center': [128.5, 35]},
                                                  assess_final=True)
                self.assertEqual(commands, [(512, 'shell', 'input', 'swipe', '360', '614', '360', '803', '500')] if eligible else [])
                self.assertFalse((root / 'pan-return').exists())
