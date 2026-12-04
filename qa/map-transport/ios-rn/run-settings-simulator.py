"""Run the settings UI against one reviewed synthetic pack on a fresh simulator."""

import argparse
import base64
from collections import Counter
from contextlib import closing
import json
from pathlib import Path
import plistlib
import socket
import socketserver
import sqlite3
import ssl
import struct
import subprocess
import sys
import tempfile
import threading
from urllib.parse import urlsplit
import uuid
import zlib
from PIL import Image


HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'ios'))
from test_tls_exchange import make_certificate

BUNDLE = 'app.trippainting.rnmapsettingsqa'
DEVICE = 'com.apple.CoreSimulator.SimDeviceType.iPhone-17'
RUNTIME = 'com.apple.CoreSimulator.SimRuntime.iOS-26-2'
TARGET = 'MapSettingsUITests'
HOST = 'tiles.openfreemap.org'
HEADERS = {
    f'Host: {HOST}', 'Accept-Encoding: identity', 'Connection: close',
    'User-Agent: TripPaintingOfflineMaps (+https://github.com/OhHyunSeo/travel-visit-tracker)',
}


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def write_json(path, data):
    path.write_text(json.dumps(data, indent=2) + '\n')


def varint(value):
    encoded = bytearray()
    while value >= 128:
        encoded.append((value & 127) | 128)
        value >>= 7
    return bytes(encoded) + bytes([value])


def protobuf_bytes(field, body):
    return varint(field * 8 + 2) + varint(len(body)) + body


def pack_resources(catalog):
    style = json.loads(catalog['rawStyle'])
    tile = json.loads(catalog['rawTileJson'])
    sprite, vector = urlsplit(style['sprite']), urlsplit(tile['tiles'][0])
    require(all(url.scheme == 'https' and url.netloc == HOST and not url.query and not url.fragment
                for url in (sprite, vector)), 'unexpected fixture resource URLs')
    require(len(catalog['regions']) == 1 and catalog['regions'][0]['minZoom'] == 8 and
            catalog['regions'][0]['regionId'] == 'gb:91817680B43621567480447', 'wrong synthetic settings region')
    geometry = b''.join(varint(x) for x in (9, 0, 0, 26, 8192, 0, 0, 8192, 8191, 0, 15))
    feature = varint(24) + varint(3) + protobuf_bytes(4, geometry)
    layer = protobuf_bytes(1, b'land') + protobuf_bytes(2, feature) + varint(40) + varint(4096) + b'\x78\x02'
    def chunk(kind, body):
        return struct.pack('>I', len(body)) + kind + body + struct.pack('>I', zlib.crc32(kind + body))
    size = 256
    png = (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0))
           + chunk(b'IDAT', zlib.compress(b'\0' * ((1 + 4 * size) * size))) + chunk(b'IEND', b''))
    resources = {vector.path.replace('{z}/{x}/{y}', '8/219/98'): ('application/x-protobuf', protobuf_bytes(3, layer))}
    for scale in ('', '@2x'):
        resources[sprite.path + scale + '.png'] = ('image/png', png)
        resources[sprite.path + scale + '.json'] = ('application/json', b'{}')
    return resources


class Fixture(socketserver.ThreadingTCPServer):
    daemon_threads = True

    def __init__(self, keys, resources):
        self.keys = keys
        self.resources = resources
        self.requests = []
        self.errors = []
        self.lock = threading.Lock()
        self.tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.tls.minimum_version = ssl.TLSVersion.TLSv1_2
        self.tls.load_cert_chain(keys / 'fixture.pem', keys / 'fixture.key')
        self.tls.set_alpn_protocols(['http/1.1'])
        self.tls.set_servername_callback(
            lambda _connection, hostname, _context: None if hostname == HOST else ssl.ALERT_DESCRIPTION_UNRECOGNIZED_NAME)
        super().__init__(('127.0.0.1', 0), Request)

    def snapshot(self):
        with self.lock:
            return {'requests': list(self.requests), 'errors': list(self.errors)}


class Request(socketserver.BaseRequestHandler):
    def handle(self):
        site = self.server
        try:
            self.request.settimeout(4)
            with site.tls.wrap_socket(self.request, server_side=True) as connection:
                require(connection.selected_alpn_protocol() == 'http/1.1', 'unexpected application protocol')
                raw = bytearray()
                while not raw.endswith(b'\r\n\r\n') and len(raw) < 8192:
                    part = connection.recv(8192 - len(raw))
                    require(part, 'unexpected EOF in request headers')
                    raw.extend(part)
                line, *headers, end, extra = raw.decode('ascii').split('\r\n')
                verb, path, protocol = line.split(' ')
                require((verb, protocol, end, extra) == ('GET', 'HTTP/1.1', '', '') and
                        len(headers) == len(HEADERS) and set(headers) == HEADERS, 'unexpected request headers')
                require(path in site.resources, 'unexpected map resource')
                content_type, body = site.resources[path]
                connection.sendall((f'HTTP/1.1 200 OK\r\nContent-Length: {len(body)}\r\n'
                                    f'Content-Type: {content_type}\r\nConnection: close\r\n'
                                    'Cache-Control: max-age=3600\r\n\r\n').encode('ascii') + body)
                with site.lock:
                    site.requests.append(path)
                try:
                    connection.unwrap().close()
                except OSError:
                    pass
        except (OSError, UnicodeError, ValueError, RuntimeError) as error:
            with site.lock:
                site.errors.append(str(error))


def run(*command, timeout=30):
    return subprocess.run(command, check=True, text=True, capture_output=True, timeout=timeout).stdout.strip()


def configured_run(source, variables):
    data = plistlib.loads(source.read_bytes())
    if 'TestConfigurations' in data:
        targets = [target for config in data['TestConfigurations'] for target in config['TestTargets']]
    else:
        targets = [value for name, value in data.items() if name == TARGET]
    require(len(targets) == 1 and targets[0].get('IsUITestBundle') is True and
            targets[0].get('UITargetAppPath') == '__TESTROOT__/Debug-iphonesimulator/TripPainting.app',
            'test configuration does not select the isolated app')
    targets[0].setdefault('EnvironmentVariables', {}).update(variables)
    path = source.parent / f'settings-{uuid.uuid4().hex}.xctestrun'
    path.write_bytes(plistlib.dumps(data))
    return path


def unique_file(container, name):
    paths = list(container.rglob(name))
    require(len(paths) == 1 and paths[0].resolve().is_relative_to(container), f'wrong {name} location')
    return paths[0]


def sqlite_rows(database, query):
    with closing(sqlite3.connect(database.as_uri() + '?mode=ro', uri=True, timeout=1)) as db:
        require(db.execute('PRAGMA quick_check').fetchall() == [('ok',)], f'invalid {database.name}')
        return db.execute(query).fetchall()


def inspect(container):
    launched = json.loads((container / 'Documents/settings-launch.json').read_bytes())
    app = unique_file(container, 'trip-painting-background-maps-v1.db')
    sdk = container / 'Library/Application Support' / BUNDLE / '.mapbox/cache.db'
    require(sdk.is_file() and sdk.resolve().is_relative_to(container), 'missing isolated SDK database')
    [(metadata, pack_id, style)] = sqlite_rows(app, 'SELECT metadata,pack_id,style_json FROM background_map_operation')
    budget = list((container / 'Documents/fixture-ledgers').glob('*/request-budget-v1.sqlite'))
    require(all(item.resolve().is_relative_to(container) for item in budget), 'budget escaped the isolated app')
    return {
        'pid': launched['pid'], 'packId': pack_id, 'operationId': json.loads(metadata)['operationId'],
        'plan': json.loads(json.loads(metadata)['plan']), 'style': style,
        'regions': sqlite_rows(sdk, 'SELECT id FROM regions'),
        'tiles': sqlite_rows(sdk, 'SELECT region_id,tile_id FROM region_tiles ORDER BY region_id,tile_id'),
        'resources': sqlite_rows(sdk, 'SELECT region_id,resource_id FROM region_resources ORDER BY region_id,resource_id'),
        'budget': [sqlite_rows(path, 'SELECT tile_attempts,reserved_bytes FROM request_budget') for path in budget],
    }


def visible_map(attachments):
    manifest = json.loads((attachments / 'manifest.json').read_bytes())
    images = [entry for test in manifest for entry in test['attachments']
              if 'Saved Map After Offline Restart' in entry.get('suggestedHumanReadableName', '')]
    require(len(images) == 1, 'missing the offline map screenshot')
    file = (attachments / images[0]['exportedFileName']).resolve()
    require(file.is_relative_to(attachments.resolve()), 'screenshot is outside the owned attachments')
    with Image.open(file) as screenshot:
        width, height = screenshot.size
        central = screenshot.crop((width // 4, height // 4, width * 3 // 4, height * 3 // 4)).convert('RGB')
        pixels = sum(abs(r - 45) <= 3 and abs(g - 100) <= 3 and abs(b - 233) <= 3
                     for r, g, b in central.getdata())
    require(pixels >= central.width * central.height * 0.05, 'the offline screenshot did not show the synthetic tile')
    return pixels


def verify_tests(test_run, output, device, fixture, region):
    port = fixture.server_address[1]
    configured = configured_run(test_run, {
        'TP_SETTINGS_PORT': str(port), 'TP_SETTINGS_REGION': region,
        'TP_SETTINGS_CERT': base64.b64encode((fixture.keys / 'fixture.der').read_bytes()).decode('ascii'),
    })
    server = threading.Thread(target=fixture.serve_forever, daemon=True)
    server.start()
    stopped = False
    try:
        def phase(name):
            proof = output / f'{name}.xcresult'
            try:
                with (output / f'{name}.log').open('w') as log:
                    subprocess.run([
                        'xcodebuild', 'test-without-building', '-xctestrun', str(configured),
                        '-destination', f'platform=iOS Simulator,id={device}', '-parallel-testing-enabled', 'NO',
                        '-only-testing:' + TARGET + '/SettingsUITests/test' + name.capitalize(),
                        '-resultBundlePath', str(proof),
                    ], check=True, stdout=log, stderr=subprocess.STDOUT, timeout=200)
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
                with (output / f'{name}-runtime-private.log').open('w') as log:
                    subprocess.run(['xcrun', 'simctl', 'spawn', device, 'log', 'show', '--last', '3m',
                                    '--style', 'compact', '--predicate', 'process == "TripPainting"'],
                                   check=False, stdout=log, stderr=subprocess.STDOUT, timeout=15)
                raise
            container = Path(run('xcrun', 'simctl', 'get_app_container', device, BUNDLE, 'data')).resolve()
            device_root = Path.home() / 'Library/Developer/CoreSimulator/Devices' / device
            require(container.is_relative_to(device_root.resolve()), 'app data is outside the owned simulator')
            data = inspect(container)
            write_json(output / f'{name}-storage.json', data)
            return data

        prepared = phase('prepare')
        require(prepared['packId'] and len(prepared['regions']) == 1 and not prepared['tiles'] and
                not prepared['budget'] and fixture.snapshot() == {'requests': [], 'errors': []},
                'preparing the pack consumed network or did not bind the SDK region')
        downloaded = phase('download')
        wire = fixture.snapshot()
        write_json(output / 'server.json', wire)
        require(not wire['errors'] and Counter(wire['requests']) == Counter(fixture.resources.keys()), 'wrong download requests')
        require(downloaded['packId'] == prepared['packId'] and downloaded['plan'] == prepared['plan'] and
                len(downloaded['regions']) == len(downloaded['tiles']) == 1 and downloaded['budget'] == [[(1, 20_480)]],
                'invalid completed pack or ledger')
        fixture.shutdown()
        fixture.server_close()
        server.join(timeout=5)
        stopped = True
        try:
            with socket.create_connection(('127.0.0.1', port), timeout=1):
                raise RuntimeError('the fixture still accepts connections')
        except ConnectionRefusedError:
            pass

        reopened = phase('offline')
        require(downloaded.pop('pid') != reopened.pop('pid') and downloaded == reopened,
                'storage changed after offline relaunch')
        run('xcrun', 'xcresulttool', 'export', 'attachments', '--path', str(output / 'offline.xcresult'),
            '--output-path', str(output / 'offline-attachments'))
        colored = visible_map(output / 'offline-attachments')
        write_json(output / 'summary.json', {'passed': True, 'regionId': reopened['plan']['regionId'],
                 'zoomRange': [reopened['plan']['minZoom'], reopened['plan']['maxZoom']],
                 'prepareRequests': 0, 'downloadRequests': len(wire['requests']), 'offlineRender': True,
                 'offlineTileColorPixels': colored, 'tiles': len(reopened['tiles']), 'budget': reopened['budget']})
    finally:
        if not stopped:
            fixture.shutdown()
            fixture.server_close()
            server.join(timeout=5)
        configured.unlink()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('stage', type=Path)
    parser.add_argument('region_name')
    parser.add_argument('results', type=Path)
    args = parser.parse_args()
    stage = args.stage.resolve()
    require(stage.parent == (HERE / '.build').resolve(), 'expected an isolated settings build')
    product = stage / 'DerivedData/Build/Products'
    [test_run] = product.glob('MapSettingsQA*.xctestrun')
    app = product / 'Debug-iphonesimulator/TripPainting.app'
    require(plistlib.loads((app / 'Info.plist').read_bytes())['CFBundleIdentifier'] == BUNDLE,
            'the target is not the settings test app')
    catalog = json.loads((stage / 'product-source/data/reviewed-background-map.json').read_bytes())
    resources = pack_resources(catalog)
    output = args.results.resolve()
    output.mkdir(mode=0o700)
    with tempfile.TemporaryDirectory(prefix='tp-map-settings-key-') as directory:
        keys = Path(directory)
        make_certificate(keys, 'fixture', 'DNS:' + HOST)
        device = str(uuid.UUID(run('xcrun', 'simctl', 'create', f'Trip Painting Settings QA {uuid.uuid4().hex[:8]}', DEVICE, RUNTIME))).upper()
        try:
            run('xcrun', 'simctl', 'boot', device, timeout=60)
            run('xcrun', 'simctl', 'bootstatus', device, '-b', timeout=165)
            with Fixture(keys, resources) as fixture:
                verify_tests(test_run, output, device, fixture, args.region_name)
        finally:
            subprocess.run(['xcrun', 'simctl', 'shutdown', device], check=False, capture_output=True, timeout=60)
            run('xcrun', 'simctl', 'delete', device, timeout=60)
            (output / 'simulator-removed.txt').write_text('yes\n')


if __name__ == '__main__':
    main()
