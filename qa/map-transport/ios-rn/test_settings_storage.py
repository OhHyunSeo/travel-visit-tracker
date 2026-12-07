import unittest

from settings_storage import inspect_location_timing, inspect_native_dwell


class LocationTimingTests(unittest.TestCase):
    def setUp(self):
        self.sample = {'regionId': 'region', 'started': 200_000, 'candidateAt': 199_336,
                       'sampleAt': 201_341, 'accuracyM': 5}

    def test_accepts_cached_candidate_followed_by_a_new_sample(self):
        timing = inspect_location_timing(self.sample, 'region')
        self.assertEqual(timing, {'accuracyM': 5, 'sampleAfterStartMs': 1341, 'cachedCandidateAgeMs': 664})

    def test_rejects_no_new_sample_or_an_out_of_window_sample(self):
        for timestamp in (199_999, 220_001):
            with self.subTest(timestamp=timestamp), self.assertRaisesRegex(RuntimeError, 'collection window'):
                inspect_location_timing({**self.sample, 'sampleAt': timestamp}, 'region')

    def test_rejects_stale_or_reversed_candidate_timing(self):
        for timestamp in (79_999, 201_342):
            with self.subTest(timestamp=timestamp), self.assertRaisesRegex(RuntimeError, 'candidate start'):
                inspect_location_timing({**self.sample, 'candidateAt': timestamp}, 'region')


class NativeDwellTests(unittest.TestCase):
    def test_dwell_requires_matching_database_row_and_elapsed_time(self):
        observation = {'start': 1000, 'firstNewSampleAt': 2000, 'checkedAt': 302000,
                       'visitId': 'visit', 'startedAt': 500, 'confirmedAt': 301000}
        visit = ('visit', 'guest', 'region', 'gps', 500, 301000, None)
        self.assertEqual(inspect_native_dwell(observation, visit),
                         {'sensorDwellMs': 300500, 'elapsedMs': 301000, 'firstSampleAfterStartMs': 1000})
        with self.assertRaisesRegex(RuntimeError, 'does not match'):
            inspect_native_dwell({**observation, 'visitId': 'different'}, visit)

    def test_dwell_rejects_an_early_confirmation(self):
        observation = {'start': 1000, 'firstNewSampleAt': 2000, 'checkedAt': 301000,
                       'visitId': 'visit', 'startedAt': 1000, 'confirmedAt': 300999}
        with self.assertRaisesRegex(RuntimeError, 'five-minute dwell threshold'):
            inspect_native_dwell(observation, ('visit', 'guest', 'region', 'gps', 1000, 300999, None))
