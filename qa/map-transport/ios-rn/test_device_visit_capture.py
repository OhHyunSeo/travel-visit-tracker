"""Check the USB snapshot reader using isolated files and database rows."""

from contextlib import closing
from importlib import import_module
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
import uuid

try:
    from PIL import Image
except ImportError:
    Image = None

capture = import_module('capture-settings-device')
HERE = Path(__file__).resolve().parent


class PrepareLedgerCopyTests(unittest.TestCase):
    def test_only_skips_usb_copy_for_confirmed_empty_trial_ledger(self):
        ledger = 'Documents/fixture-ledgers'
        for bundle, files, empty in ((capture.BUNDLE, [], True),
                                     (capture.BUNDLE, [{'name': 'operation'}], False),
                                     ('other.bundle', [], False)):
            with self.subTest(bundle=bundle, files=files), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                with patch.object(capture, '_device', return_value={'domainIdentifier': bundle, 'files': files}), \
                     patch.object(capture, 'copy_from_trial') as copied:
                    capture.copy_snapshot('device', root, 'prepare')
                self.assertEqual((root / ledger).is_dir(), empty)
                self.assertEqual(ledger in [call.args[2] for call in copied.call_args_list], not empty)


@unittest.skipUnless(Image, 'requires Pillow for the synthetic photo')
class DeviceVisitCaptureTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.documents = self.root / 'Documents'
        sql = self.documents / 'SQLite'
        sql.mkdir(parents=True)
        self.db = sql / 'trip-painting-v1.db'
        with closing(sqlite3.connect(self.db)) as db:
            db.executescript("""
                CREATE TABLE visits(id, owner_id, region_id, source, started_at, confirmed_at, deleted_at);
                CREATE TABLE photos(id, owner_id, visit_id, uri);
                CREATE TABLE outbox(id, owner_id, entity_type, entity_id, operation, attempts);
            """)
        catalog = json.loads((HERE / 'settings-catalog.fixture.json').read_bytes())
        paths = list(capture.pack_resources(catalog))
        (self.documents / 'settings-loopback-traffic.json').write_text(json.dumps({'requests': paths, 'rejections': 0}))
        (self.documents / 'settings-loopback-port.txt').write_text('4567')
        self.region = catalog['regions'][0]['regionId']
        self.map = dict(pid=1, plan={'regionId': self.region}, packId='pack', operationId='operation',
                        regions=[[1]], tiles=[[1, 2]], budget=[[[1, 20480]]])
        mock = patch.object(capture, 'inspect_map')
        self.inspect = mock.start()
        self.addCleanup(mock.stop)
        self.prepared = {'phase': 'prepare', 'port': 4567, 'map': {**self.map, 'tiles': [], 'budget': []}}
        self.download = self.read('download', 1, self.prepared)
        self.photo = str(uuid.uuid4())
        self.relative = Path('Documents/visit-photos') / (self.photo + '.png')
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("INSERT INTO visits VALUES('v','guest',?,'gps',0,300000,NULL)", (self.region,))
            db.execute("INSERT INTO photos VALUES(?,'guest','v',?)", (self.photo, str(self.relative.relative_to('Documents'))))
            db.executemany("INSERT INTO outbox VALUES(?,'guest',?,?,'upsert',0)",
                           [('a', 'photo', self.photo), ('b', 'visit', 'v')])

    def read(self, phase, pid, before, copy_file=None, native_dwell=False):
        online = phase == 'download'
        self.inspect.return_value = {**self.map, 'pid': pid}
        (self.documents / 'settings-launch.json').write_text(json.dumps({
            'pid': pid, 'mode': 'embedded-online' if online else 'embedded-offline', 'listening': online}))
        return capture.check(phase, pid, self.root, before, copy_file, native_dwell=native_dwell)

    def test_native_dwell_requires_fresh_photo_proof_without_copying_photo(self):
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("UPDATE visits SET confirmed_at=300950")
            db.execute("UPDATE photos SET uri=?", (f'visit-photos/{self.photo}.heic',))
        evidence = {'visitId': 'v', 'startedAt': 0, 'confirmedAt': 300950,
                    'start': 0, 'firstNewSampleAt': 2000, 'checkedAt': 301000}
        (self.documents / 'settings-native-dwell.json').write_text(json.dumps(evidence))
        proof = self.documents / 'settings-photo-proof.json'
        def write_proof(pid, digest):
            proof.write_text(json.dumps({'pid': pid, 'photoId': self.photo, 'bytes': 815000, 'sha256': digest}))

        write_proof(2, 'a' * 64)
        recorded = self.read('record', 2, self.download, lambda _: self.fail('photo copied'), native_dwell=True)
        self.assertEqual(recorded['nativeDwell']['sensorDwellMs'], 300950)
        with self.assertRaisesRegex(RuntimeError, 'not read in this process'):
            self.read('reopen', 3, recorded, native_dwell=True)
        write_proof(3, 'b' * 64)
        with self.assertRaisesRegex(RuntimeError, 'photo or queued backup changed'):
            self.read('reopen', 3, recorded, native_dwell=True)
        write_proof(3, 'a' * 64)
        reopened = self.read('reopen', 3, recorded, native_dwell=True)
        self.assertEqual(recorded['visit'], reopened['visit'])

    def fetch_photo(self, relative):
        self.assertEqual(relative, self.relative)
        target = self.root / relative
        target.parent.mkdir(exist_ok=True)
        Image.new('RGB', (32, 24), (24, 188, 91)).save(target)

    def test_empty_then_record_and_new_process_with_identical_photo(self):
        self.assertTrue(self.download['emptyBeforeRecording'])
        recorded = self.read('record', 2, self.download, self.fetch_photo)
        reopened = self.read('reopen', 3, recorded)
        self.assertEqual(recorded['visit'], reopened['visit'])
        self.assertEqual(len(reopened['visit']['outbox']), 2)

    def test_existing_visit_or_same_process_cannot_establish_reopen(self):
        occupied = self.read('download', 1, self.prepared)
        self.assertFalse(occupied['emptyBeforeRecording'])
        with self.assertRaisesRegex(RuntimeError, 'empty visit store'):
            self.read('record', 2, occupied)
        recorded = self.read('record', 2, self.download, self.fetch_photo)
        with self.assertRaisesRegex(RuntimeError, 'after relaunch'):
            self.read('reopen', 2, recorded)

    def test_changed_file_is_rejected_even_when_its_pixels_match(self):
        recorded = self.read('record', 2, self.download, self.fetch_photo)
        Image.new('RGB', (32, 24), (24, 188, 91)).save(self.root / self.relative, compress_level=0)
        with self.assertRaisesRegex(RuntimeError, 'photo or queued backup changed'):
            self.read('reopen', 3, recorded)

    def test_refuses_an_unexpected_file_before_usb_copy(self):
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("UPDATE photos SET uri='../other.png'")
        with self.assertRaisesRegex(RuntimeError, 'unexpected photo URI'):
            self.read('record', 2, self.download, lambda _: self.fail('unexpected USB copy'))
