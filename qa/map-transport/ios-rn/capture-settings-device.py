"""Compare the isolated physical iPhone settings app's map storage over USB."""

import argparse
from collections import Counter
import json
from pathlib import Path
import sys
import tempfile
import time
import uuid

from settings_fixture import pack_resources, require
from settings_storage import inspect_map


HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'ios-maplibre'))
from action_delivery import _device, _read


BUNDLE = 'app.trippainting.rnmapdevicesettingsqa'


def copy_snapshot(device, container):
    paths = ('Documents/settings-launch.json', 'Documents/settings-loopback-traffic.json',
             'Documents/settings-loopback-port.txt', 'Documents/SQLite', 'Documents/fixture-ledgers',
             f'Library/Application Support/{BUNDLE}/.mapbox')
    for path in paths:
        target = container / path
        target.parent.mkdir(parents=True, exist_ok=True)
        _device(device, ('copy', 'from'), ('--domain-type', 'appDataContainer', '--domain-identifier', BUNDLE,
                '--source', path, '--destination', str(target)), deadline=time.monotonic() + 8, document=True)


def check(phase, pid, container, baseline):
    documents = container / 'Documents'
    launch = _read(documents / 'settings-launch.json')
    online = phase != 'offline'
    require(launch == {'pid': pid, 'mode': 'embedded-online' if online else 'embedded-offline', 'listening': online},
            'the isolated app process, fixture mode or listener is different')
    wire = _read(documents / 'settings-loopback-traffic.json')
    require(set(wire) == {'requests', 'rejections'} and type(wire['requests']) is list and wire['rejections'] == 0,
            'unexpected traffic in the isolated fixture')
    port = int((documents / 'settings-loopback-port.txt').read_text())
    data = json.loads(json.dumps(inspect_map(container, BUNDLE)))
    require(1024 <= port <= 65_535 and data['packId'] and len(data['regions']) == 1,
            'unexpected loopback port or map pack count')
    if phase == 'prepare':
        require(wire['requests'] == [] and data['tiles'] == data['budget'] == [],
                'pack preparation consumed network or saved a tile')
    else:
        expected = pack_resources(json.loads((HERE / 'settings-catalog.fixture.json').read_bytes()))
        require(Counter(wire['requests']) == Counter(expected.keys()) and len(data['tiles']) == 1 and
                data['budget'] == [[[1, 20_480]]], 'wrong download requests, tile or budget')
        before = baseline['map']
        require(port == baseline['port'] and all(data[key] == before[key] for key in ('packId', 'plan', 'operationId')),
                'the port or map plan changed')
        if phase == 'download':
            require(before['pid'] == data['pid'], 'the app restarted before the download finished')
        else:
            require(before['pid'] != data['pid'] and wire == baseline['wire'] and
                    {**data, 'pid': before['pid']} == before,
                    'stored data or traffic changed after relaunch')
    return {'phase': phase, 'port': port, 'map': data, 'wire': wire}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('phase', choices=('prepare', 'download', 'offline'))
    parser.add_argument('output', type=Path, help='a new JSON file for the checked snapshot')
    parser.add_argument('--device', type=uuid.UUID, required=True)
    parser.add_argument('--pid', type=int, required=True)
    parser.add_argument('--baseline', type=Path)
    args = parser.parse_args()
    previous = {'download': 'prepare', 'offline': 'download'}.get(args.phase)
    baseline = json.loads(args.baseline.read_bytes()) if args.baseline else None
    require((baseline or {}).get('phase') == previous and 0 < args.pid < 2**31, 'wrong phase baseline or PID')
    require(not args.output.exists(), 'the output file already exists')
    with tempfile.TemporaryDirectory(prefix='tp-settings-device-') as directory:
        root = Path(directory).resolve()
        copy_snapshot(str(args.device).upper(), root)
        result = check(args.phase, args.pid, root, baseline)
    with args.output.open('x') as output:
        json.dump(result, output, indent=2)
        output.write('\n')
    print(f'{args.phase}: {len(result["wire"]["requests"])} fixture requests, {len(result["map"]["tiles"])} saved tile(s)')


if __name__ == '__main__':
    main()
