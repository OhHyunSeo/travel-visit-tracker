"""Compare the isolated physical iPhone settings app's map storage over USB."""

import argparse
from collections import Counter
import json
from pathlib import Path
import sys
import tempfile
import time
import uuid

from settings_fixture import pack_resources, require, settings_region
from settings_storage import inspect_map, inspect_native_dwell, inspect_visit, sqlite_rows, unique_file


HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'ios-maplibre'))
from action_delivery import _device, _read


BUNDLE = 'app.trippainting.rnmapdevicesettingsqa'
PREVIOUS = {'prepare': None, 'download': 'prepare', 'offline': 'download',
            'record': 'download', 'reopen': 'record'}


def copy_from_trial(device, container, path):
    target = container / path
    target.parent.mkdir(parents=True, exist_ok=True)
    _device(device, ('copy', 'from'), ('--domain-type', 'appDataContainer', '--domain-identifier', BUNDLE,
            '--source', str(path), '--destination', str(target)), deadline=time.monotonic() + 8, document=True)


def copy_snapshot(device, container, phase):
    paths = ('Documents/settings-launch.json', 'Documents/settings-loopback-traffic.json',
             'Documents/settings-loopback-port.txt', 'Documents/SQLite', 'Documents/fixture-ledgers',
             f'Library/Application Support/{BUNDLE}/.mapbox')
    for path in paths:
        if phase == 'prepare' and path == 'Documents/fixture-ledgers':
            # CoreDevice cannot copy an empty directory to a new destination.
            listing = _device(device, ('info', 'files'), ('--domain-type', 'appDataContainer',
                              '--domain-identifier', BUNDLE, '--subdirectory', path, '--recurse'),
                              deadline=time.monotonic() + 8)
            if listing.get('domainIdentifier') == BUNDLE and listing.get('files') == []:
                (container / path).mkdir(parents=True, exist_ok=True)
                continue
        copy_from_trial(device, container, path)


def check(phase, pid, container, baseline, copy_attachment=None, catalog=None, native_dwell=False):
    require((baseline or {}).get('phase') == PREVIOUS[phase], 'wrong phase baseline')
    documents = container / 'Documents'
    launch = _read(documents / 'settings-launch.json')
    online = phase in ('prepare', 'download')
    require(launch == {'pid': pid, 'mode': 'embedded-online' if online else 'embedded-offline', 'listening': online},
            'the isolated app process, fixture mode or listener is different')
    wire = _read(documents / 'settings-loopback-traffic.json')
    require(set(wire) == {'requests', 'rejections'} and type(wire['requests']) is list and wire['rejections'] == 0,
            'unexpected traffic in the isolated fixture')
    port = int((documents / 'settings-loopback-port.txt').read_text())
    data = json.loads(json.dumps(inspect_map(container, BUNDLE)))
    require(1024 <= port <= 65_535 and data['packId'] and len(data['regions']) == 1,
            'unexpected loopback port or map pack count')
    if catalog is None:
        catalog = json.loads((HERE / 'settings-catalog.fixture.json').read_bytes())
    area = settings_region(catalog['regions'][0]['regionId'])
    require(data['plan']['regionId'] == area['regionId'], 'the stored region differs from the fixture catalog')
    if phase == 'prepare':
        require(wire['requests'] == [] and data['tiles'] == data['budget'] == [],
                'pack preparation consumed network or saved a tile')
    else:
        expected = pack_resources(catalog)
        tile_count = len(area['tiles'])
        require(Counter(wire['requests']) == Counter(expected.keys()) and len(data['tiles']) == tile_count and
                data['budget'] == [[[tile_count, len(expected) * 4096]]], 'wrong download requests, tile or budget')
        before = baseline['map']
        require(port == baseline['port'] and all(data[key] == before[key] for key in ('packId', 'plan', 'operationId')),
                'the port or map plan changed')
        if phase == 'download':
            require(before['pid'] == data['pid'], 'the app restarted before the download finished')
        else:
            require(before['pid'] != data['pid'] and wire == baseline['wire'] and
                    {**data, 'pid': before['pid']} == before,
                    'stored data or traffic changed after relaunch')
    result = {'phase': phase, 'port': port, 'map': data, 'wire': wire}
    if phase == 'download':
        db_name = 'trip-painting-v1.db'
        root = documents / 'SQLite'
        require(root.is_dir(), 'missing SQLite snapshot')
        empty = True
        if any(root.rglob(db_name)):
            db = unique_file(root, db_name)
            empty = sqlite_rows(db, 'SELECT (SELECT count(*) FROM visits), (SELECT count(*) FROM photos), '
                                    '(SELECT count(*) FROM outbox)') == [(0, 0, 0)]
        result['emptyBeforeRecording'] = empty
    if phase in ('record', 'reopen'):
        if phase == 'record':
            require(baseline.get('emptyBeforeRecording') is True, 'download did not establish an empty visit store')
        device_photo = None
        if native_dwell:
            device_photo = _read(documents / 'settings-photo-proof.json')
            require(device_photo['pid'] == pid, 'the photo was not read in this process')
        visit = inspect_visit(container, data['plan']['regionId'], native_dwell, copy_attachment, device_photo)
        if native_dwell:
            observation = _read(documents / 'settings-native-dwell.json')
            result['nativeDwell'] = inspect_native_dwell(observation, visit['visits'][0], device=True)
        result['visit'] = json.loads(json.dumps(visit))
        if phase == 'reopen':
            require(result.get('nativeDwell') == baseline.get('nativeDwell'), 'the dwell evidence changed')
            require(result['visit'] == baseline['visit'], 'the offline visit, photo or queued backup changed')
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('phase', choices=PREVIOUS)
    parser.add_argument('output', type=Path, help='a new JSON file for the checked snapshot')
    parser.add_argument('--device', type=uuid.UUID, required=True)
    parser.add_argument('--pid', type=int, required=True)
    parser.add_argument('--baseline', type=Path)
    parser.add_argument('--native-dwell', action='store_true',
                        help='verify the device location result and photo digest without copying the image')
    parser.add_argument('--catalog', type=Path, default=HERE / 'settings-catalog.fixture.json',
                        help='local catalog used to build this trial app')
    args = parser.parse_args()
    if args.native_dwell and args.phase not in ('record', 'reopen'):
        parser.error('--native-dwell applies to record and reopen only')
    previous = PREVIOUS[args.phase]
    baseline = json.loads(args.baseline.read_bytes()) if args.baseline else None
    require((baseline or {}).get('phase') == previous and 0 < args.pid < 2**31, 'wrong phase baseline or PID')
    require(not args.output.exists(), 'the output file already exists')
    with tempfile.TemporaryDirectory(prefix='tp-settings-device-') as directory:
        root = Path(directory).resolve()
        device = str(args.device).upper()
        copy_snapshot(device, root, args.phase)
        if args.native_dwell:
            for name in ('settings-native-dwell.json', 'settings-photo-proof.json'):
                copy_from_trial(device, root, Path('Documents') / name)
        result = check(args.phase, args.pid, root, baseline,
                       None if args.native_dwell else lambda path: copy_from_trial(device, root, path),
                       json.loads(args.catalog.read_bytes()), args.native_dwell)
    with args.output.open('x') as output:
        json.dump(result, output, indent=2)
        output.write('\n')
    print(f'{args.phase}: {len(result["wire"]["requests"])} fixture requests, {len(result["map"]["tiles"])} saved tile(s)')


if __name__ == '__main__':
    main()
