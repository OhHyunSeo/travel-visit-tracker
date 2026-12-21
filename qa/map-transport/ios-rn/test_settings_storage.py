from contextlib import closing
from importlib import import_module
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from settings_storage import inspect_location_timing, inspect_native_dwell


class TileWriteTrialTests(unittest.TestCase):
    def test_fault_only_applies_to_empty_trial_pack_and_can_be_removed(self):
        self.check_fault(full=False)

    def test_exhausted_row_ids_return_sqlite_full_on_tile_insert_only(self):
        self.check_fault(full=True)

    def check_fault(self, *, full):
        trial = import_module('run-settings-simulator')
        pack = dict(packId='trial', operationId='one', regions=[(1,)], tiles=[])
        with tempfile.TemporaryDirectory() as folder:
            container = Path(folder).resolve()
            sdk = container / 'Library/Application Support' / trial.BUNDLE / '.mapbox/cache.db'
            sdk.parent.mkdir(parents=True)
            with closing(sqlite3.connect(sdk)) as db, \
                    patch.object(trial, 'isolated_container', return_value=container), \
                    patch.object(trial, 'inspect_map', return_value=pack):
                db.execute('CREATE TABLE region_tiles (tile_id INTEGER)')
                with self.assertRaisesRegex(RuntimeError, 'unexpected SDK pack'):
                    trial.block_tile_write('device', {**pack, 'operationId': 'another'}, True)
                trial.block_tile_write('device', pack, True, full=full)
                db.execute('CREATE TABLE region_resources (resource_id INTEGER)')
                with db:
                    db.execute('INSERT INTO region_resources VALUES (2)')
                failure = 'database or disk is full' if full else 'synthetic SDK tile write failure'
                with self.assertRaisesRegex(sqlite3.DatabaseError, failure) as caught, db:
                    db.execute('INSERT INTO region_tiles VALUES (1)')
                if full and hasattr(caught.exception, 'sqlite_errorcode'):
                    self.assertEqual(caught.exception.sqlite_errorcode, sqlite3.SQLITE_FULL)
                self.assertEqual(db.execute('SELECT * FROM region_tiles').fetchall(), [])
                trial.block_tile_write('device', pack, False, full=full)
                self.assertEqual(db.execute("SELECT name FROM sqlite_master WHERE name GLOB 'tp_trial_*'").fetchall(), [])
                self.assertEqual(db.execute('SELECT * FROM region_resources').fetchall(), [(2,)])
                db.execute('INSERT INTO region_tiles VALUES (1)')
                self.assertEqual(db.execute('SELECT * FROM region_tiles').fetchall(), [(1,)])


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
    def test_device_observation_window_follows_the_current_candidate(self):
        observation = {'start': 1000, 'firstNewSampleAt': 151000, 'checkedAt': 451900,
                       'visitId': 'visit', 'startedAt': 151000, 'confirmedAt': 451500}
        visit = ('visit', 'guest', 'region', 'gps', 151000, 451500, None)
        timing = inspect_native_dwell(observation, visit, device=True)
        self.assertEqual(timing['sensorDwellMs'], 300500)
        with self.assertRaisesRegex(RuntimeError, 'fresh sample'):
            inspect_native_dwell(observation, visit)
        with self.assertRaisesRegex(RuntimeError, 'before the current recording'):
            inspect_native_dwell({**observation, 'start': 151001, 'firstNewSampleAt': 152000}, visit, device=True)
        with self.assertRaisesRegex(RuntimeError, 'fresh sample'):
            inspect_native_dwell({**observation, 'checkedAt': 526001}, visit, device=True)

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
