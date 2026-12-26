"""Run the settings UI against one reviewed synthetic pack on a fresh simulator."""

import argparse
import base64
from collections import Counter
from contextlib import closing
from hashlib import sha256
import json
from pathlib import Path
import plistlib
import socket
import socketserver
import sqlite3
import ssl
import subprocess
import tempfile
import threading
import uuid
from settings_fixture import settings_region, HOST, make_certificate, pack_resources, require
from settings_storage import inspect_location_timing, inspect_map, inspect_native_dwell, inspect_visit, sqlite_rows


HERE = Path(__file__).resolve().parent

BUNDLE = 'app.trippainting.rnmapsettingsqa'
DEVICE = 'com.apple.CoreSimulator.SimDeviceType.iPhone-17'
RUNTIME = 'com.apple.CoreSimulator.SimRuntime.iOS-26-2'
TARGET = 'MapSettingsUITests'
HEADERS = {
    f'Host: {HOST}', 'Accept-Encoding: identity', 'Connection: close',
    'User-Agent: TripPaintingOfflineMaps (+https://github.com/OhHyunSeo/travel-visit-tracker)',
}


def write_json(path, data):
    path.write_text(json.dumps(data, indent=2) + '\n')


class Fixture(socketserver.ThreadingTCPServer):
    daemon_threads = True

    def __init__(self, keys, resources):
        self.keys = keys
        self.resources = resources
        self.requests = []
        self.errors = []
        self.lock = threading.Lock()
        self.truncated_path = None
        self.truncations = 0
        self.tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.tls.minimum_version = ssl.TLSVersion.TLSv1_2
        self.tls.load_cert_chain(keys / 'fixture.pem', keys / 'fixture.key')
        self.tls.set_alpn_protocols(['http/1.1'])
        self.tls.set_servername_callback(
            lambda _connection, hostname, _context: None if hostname == HOST else ssl.ALERT_DESCRIPTION_UNRECOGNIZED_NAME)
        super().__init__(('127.0.0.1', 0), Request)

    def snapshot(self):
        with self.lock:
            return {'requests': list(self.requests), 'errors': list(self.errors),
                    'truncations': self.truncations}

    def truncate(self, path):
        with self.lock:
            self.truncated_path = path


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
                require(path in site.resources, f'unexpected synthetic map resource: {path[:144]}')
                content_type, body = site.resources[path]
                with site.lock:
                    truncate = path == site.truncated_path
                # Keep the original Content-Length so a short response cannot look complete.
                payload = body[:len(body) // 2] if truncate else body
                connection.sendall((f'HTTP/1.1 200 OK\r\nContent-Length: {len(body)}\r\n'
                                    f'Content-Type: {content_type}\r\nConnection: close\r\n'
                                    'Cache-Control: max-age=3600\r\n\r\n').encode('ascii') + payload)
                with site.lock:
                    site.requests.append(path)
                    if truncate:
                        site.truncations += 1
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


def screenshot_file(attachments, name):
    manifest = json.loads((attachments / 'manifest.json').read_bytes())
    images = [entry for test in manifest for entry in test['attachments']
              if name in entry.get('suggestedHumanReadableName', '')]
    require(len(images) == 1, f'expected one screenshot named {name}')
    file = (attachments / images[0]['exportedFileName']).resolve()
    require(file.is_relative_to(attachments.resolve()), 'screenshot is outside the owned attachments')
    return file


def screenshot_colors(attachments, name, targets):
    from PIL import Image

    with Image.open(screenshot_file(attachments, name)) as screenshot:
        width, height = screenshot.size
        central = screenshot.crop((width // 4, height // 4, width * 3 // 4, height * 3 // 4)).convert('RGB')
    palette = central.getcolors(maxcolors=central.width * central.height)
    counts = {}
    for key, (color, tolerance) in targets.items():
        counts[key] = sum(count for count, pixel in palette
                          if all(abs(value - expected) <= tolerance for value, expected in zip(pixel, color)))
    return counts, central.width * central.height


def visible_map(attachments):
    counts, area = screenshot_colors(attachments, 'Saved Map After Offline Restart', {'tile': ((45, 100, 233), 3)})
    require(counts['tile'] >= area * 0.05, 'the offline screenshot did not show the synthetic tile')
    return counts['tile']


def visible_product_map(attachments, output):
    # RegionMap draws unvisited land (#304a4a at 8%) over the blue fixture tile.
    tile_colors = {'tile': ((45, 100, 233), 3), 'unvisitedOverTile': ((45, 98, 220), 3)}
    colors = {**tile_colors, 'selected': ((17, 212, 196), 4),
              'selectedOverTile': ((32, 150, 216), 9)}
    before, _ = screenshot_colors(attachments, 'Product Boundary Before Toggle', colors)
    saved, area = screenshot_colors(attachments, 'Product Saved Map With Visit', colors)
    after, _ = screenshot_colors(attachments, 'Product Boundary After Toggle', colors)
    photo, _ = screenshot_colors(attachments, 'Product Visit Photo', {'photo': ((24, 188, 91), 4)})
    outside, _ = screenshot_colors(attachments, 'Product Outside Saved Region', {
        **colors, 'unvisited': ((48, 74, 74), 4),
    })
    returned, returned_area = screenshot_colors(attachments, 'Product Saved Map After Outside', tile_colors)
    saved_tile = saved['tile'] + saved['unvisitedOverTile']
    returned_tile = returned['tile'] + returned['unvisitedOverTile']
    pixels = {'boundaryBefore': before, 'saved': saved, 'boundaryAfter': after, 'photo': photo['photo'],
              'outside': outside, 'savedAfterOutside': returned['tile'],
              'savedTileCoverage': saved_tile, 'returnedTileCoverage': returned_tile}
    write_json(output / 'product-map-pixels.json', pixels)
    tile_signatures = (*tile_colors, 'selectedOverTile')
    require(all(frame[key] == 0 for frame in (before, after) for key in tile_signatures)
            and min(before['selected'], after['selected']) >= 1000,
            'the boundary-only map did not show the selected visited region both times')
    require(saved_tile >= area * 0.05 and saved['selectedOverTile'] >= 1000,
            'the product map did not show the saved tile and selected region together')
    require(photo['photo'] >= 1000, 'the product visit page did not show the selected synthetic photo')
    require(all(outside[key] == 0 for key in tile_signatures) and outside['unvisited'] >= 1000,
            'selecting outside the pack did not return to the unvisited boundary')
    require(returned_tile >= returned_area * 0.05, 'the saved tile did not return after leaving the pack')
    return pixels


def isolated_container(device):
    container = Path(run('xcrun', 'simctl', 'get_app_container', device, BUNDLE, 'data')).resolve()
    device_root = Path.home() / 'Library/Developer/CoreSimulator/Devices' / device
    require(container.is_relative_to(device_root.resolve()), 'app data is outside the owned simulator')
    return container


def block_tile_write(device, prepared, block, *, full=False):
    # Both phases terminate the isolated QA app before changing its synthetic SDK database.
    container = isolated_container(device)
    current = inspect_map(container, BUNDLE)
    require(all(current[field] == prepared[field] for field in ('packId', 'operationId', 'regions'))
            and not current['tiles'] and len(current['regions']) == 1, 'unexpected SDK pack for write trial')
    sdk = container / 'Library/Application Support' / BUNDLE / '.mapbox/cache.db'
    require(sdk.resolve() == sdk and sdk.stat().st_nlink == 1, 'unexpected SDK database link')
    with closing(sqlite3.connect(sdk.as_uri() + '?mode=rw', uri=True, timeout=1)) as db:
        with db:
            db.execute('BEGIN IMMEDIATE')
            if block and full:
                # Exhaust the fixture's row IDs, not the host disk. SQLite returns SQLITE_FULL
                # on the next automatic insert (https://www.sqlite.org/autoinc.html).
                db.execute('CREATE TABLE tp_trial_capacity (id INTEGER PRIMARY KEY AUTOINCREMENT)')
                db.execute('INSERT INTO tp_trial_capacity VALUES (9223372036854775807)')
                db.execute("""CREATE TRIGGER tp_trial_reject_tile BEFORE INSERT ON region_tiles
                              BEGIN INSERT INTO tp_trial_capacity VALUES (NULL); END""")
            elif block:
                db.execute("""CREATE TRIGGER tp_trial_reject_tile BEFORE INSERT ON region_tiles
                              BEGIN SELECT RAISE(ABORT, 'synthetic SDK tile write failure'); END""")
            else:
                db.execute('DROP TRIGGER tp_trial_reject_tile')
                if full:
                    db.execute('DROP TABLE tp_trial_capacity')
            require(db.execute('PRAGMA quick_check').fetchall() == [('ok',)], 'invalid SDK database')


def verify_tests(test_run, output, device, resources, area, fixture=None,
                 offline_visit=False, product_map=False, location_watch=False, native_dwell=False,
                 retry_fault=None):
    symbol_trial = any(path.startswith('/fonts/') for path in resources)
    mac_environment = ({
        'TP_SETTINGS_PORT': str(fixture.server_address[1]),
        'TP_SETTINGS_CERT': base64.b64encode((fixture.keys / 'fixture.der').read_bytes()).decode('ascii'),
    } if fixture else None)
    server = threading.Thread(target=fixture.serve_forever, daemon=True) if fixture else None
    if server:
        server.start()
    stopped = False
    try:
        def phase(name):
            online = name in ('prepare', 'download', 'interrupted', 'retry')
            variables = mac_environment or {'TP_SETTINGS_MODE': 'embedded-online' if online else 'embedded-offline'}
            configured = configured_run(test_run, {**variables, 'TP_SETTINGS_REGION': area['name'],
                                                   'TP_SETTINGS_OFFLINE_VISIT': '1' if offline_visit else '0',
                                                   'TP_SETTINGS_PRODUCT_MAP': '1' if product_map else '0',
                                                   'TP_SETTINGS_TRUNCATE_TILE': '1' if retry_fault == 'network' else '0',
                                                   'TP_SETTINGS_NATIVE_DWELL': '1' if native_dwell else '0'})
            proof = output / f'{name}.xcresult'
            try:
                with (output / f'{name}.log').open('w') as log:
                    subprocess.run([
                        'xcodebuild', 'test-without-building', '-xctestrun', str(configured),
                        '-destination', f'platform=iOS Simulator,id={device}', '-parallel-testing-enabled', 'NO',
                        '-only-testing:' + TARGET + '/SettingsUITests/test' + name.capitalize(),
                        '-resultBundlePath', str(proof),
                    ], check=True, stdout=log, stderr=subprocess.STDOUT,
                       timeout=470 if name == 'record' and native_dwell else 200)
            except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
                if fixture:
                    write_json(output / f'{name}-server.json', fixture.snapshot())
                with (output / f'{name}-runtime-private.log').open('w') as log:
                    subprocess.run(['xcrun', 'simctl', 'spawn', device, 'log', 'show', '--last', '3m',
                                    '--style', 'compact', '--predicate', 'process == "TripPainting"'],
                                   check=False, stdout=log, stderr=subprocess.STDOUT, timeout=15)
                raise
            finally:
                configured.unlink()
            container = isolated_container(device)
            data = inspect_map(container, BUNDLE)
            if symbol_trial:
                sdk = container / 'Library/Application Support' / BUNDLE / '.mapbox/cache.db'
                data['packResourceURLs'] = sqlite_rows(sdk, '''
                    SELECT rr.region_id, r.url FROM region_resources rr
                    JOIN resources r ON r.id = rr.resource_id
                    ORDER BY rr.region_id, r.url
                ''')
            write_json(output / f'{name}-storage.json', data)
            if offline_visit and not online:
                data['visitEvidence'] = inspect_visit(container, data['plan']['regionId'], native_dwell)
                write_json(output / f'{name}-visit.json', data['visitEvidence'])
            if name == 'location':
                data['locationEvidence'] = json.loads((container / 'Documents/settings-location-observation.json').read_bytes())
            if name == 'record' and native_dwell:
                data['nativeDwellEvidence'] = json.loads((container / 'Documents/settings-native-dwell.json').read_bytes())
            if fixture:
                return data, fixture.snapshot(), fixture.server_address[1]

            documents = container / 'Documents'
            launch = json.loads((documents / 'settings-launch.json').read_bytes())
            require(launch['mode'] == variables['TP_SETTINGS_MODE'] and launch['listening'] is online,
                    'the embedded listener did not match the test phase')
            wire = json.loads((documents / 'settings-loopback-traffic.json').read_bytes())
            return data, {'requests': wire['requests'], 'errors': wire['rejections']}, int((documents / 'settings-loopback-port.txt').read_text())

        def phase_with_location(name, speed):
            run('xcrun', 'simctl', 'privacy', device, 'grant', 'location', BUNDLE)
            run('xcrun', 'simctl', 'location', device, 'start', f'--speed={speed}', '--interval=2',
                *(f'{lat},{lon}' for lon, lat in area['route']))
            try:
                return phase(name)
            finally:
                run('xcrun', 'simctl', 'location', device, 'clear')

        prepared, before, _ = phase('prepare')
        require(prepared['packId'] and len(prepared['regions']) == 1 and not prepared['tiles'] and
                not prepared['budget'] and not before['requests'] and not before['errors'],
                'preparing the pack consumed network or did not bind the SDK region')
        expected = Counter(resources.keys())
        failed_attempts = 0
        if retry_fault:
            [tile] = [url for url in resources if not url.startswith('/sprites/')]
            if retry_fault == 'network':
                fixture.truncate(tile)
            else:
                block_tile_write(device, prepared, True, full=retry_fault == 'full')
            interrupted, first_wire, _ = phase('interrupted')
            write_json(output / 'interrupted-server.json', first_wire)
            # The SDK may automatically retry a truncated tile before the user pauses.
            failed_attempts = first_wire['truncations'] if retry_fault == 'network' else 1
            expected[tile] = failed_attempts
            require(failed_attempts > 0 and not first_wire['errors'] and
                    Counter(first_wire['requests']) == expected and
                    interrupted['operationId'] == prepared['operationId'] and
                    interrupted['packId'] == prepared['packId'] and not interrupted['tiles'] and
                    interrupted['budget'] == [[(failed_attempts, len(first_wire['requests']) * 4096)]],
                    'the first transfer did not leave the original incomplete pack and charges')
            if retry_fault == 'network':
                fixture.truncate(None)
            else:
                block_tile_write(device, prepared, False, full=retry_fault == 'full')
            expected[tile] += 1
        downloaded, wire, port = phase('retry' if retry_fault else 'download')
        write_json(output / 'server.json', wire)
        require(not wire['errors'] and Counter(wire['requests']) == expected, 'wrong download requests')
        require(downloaded['packId'] == prepared['packId'] and downloaded['plan'] == prepared['plan'] and
                downloaded['operationId'] == prepared['operationId'] and downloaded['regions'] == prepared['regions'] and
                downloaded['plan']['regionId'] == area['regionId'] and len(downloaded['regions']) == 1 and
                len(downloaded['tiles']) == len(area['tiles']) and
                downloaded['budget'] == [[(len(area['tiles']) + failed_attempts, len(wire['requests']) * 4096)]],
                'invalid completed pack or ledger')
        if retry_fault:
            require(wire['truncations'] == first_wire['truncations'], 'retry returned an incomplete body')
            require(len(interrupted['resources']) == 5 and
                    sorted(interrupted['resources']) == sorted(downloaded['resources']),
                    'style or sprite links changed during the tile retry')
        if symbol_trial:
            [(region_id,)] = downloaded['regions']
            style_digest = sha256(downloaded['style'].encode('utf-8')).hexdigest()
            root = f'https://offline-style.trip-painting.invalid/v2/{downloaded["operationId"]}/{style_digest}'
            symbols = [path for path in resources if path.startswith(('/fonts/', '/sprites/'))]
            urls = [root + '/style.json', *(root + '/resource' + path for path in symbols)]
            require(downloaded['packResourceURLs'] == sorted((region_id, url) for url in urls),
                    'the saved pack does not link the expected style, font ranges and sprite files')
        if fixture:
            fixture.shutdown()
            fixture.server_close()
            server.join(timeout=5)
        stopped = True
        try:
            with socket.create_connection(('127.0.0.1', port), timeout=1):
                raise RuntimeError('the fixture still accepts connections')
        except ConnectionRefusedError:
            pass

        baseline_pid = downloaded.pop('pid')
        phase_pids = {baseline_pid}
        if offline_visit:
            recorded, record_wire, record_port = phase_with_location('record', 0.2) if native_dwell else phase('record')
            visit_evidence = recorded.pop('visitEvidence')
            if native_dwell:
                dwell_evidence = recorded.pop('nativeDwellEvidence')
                write_json(output / 'foreground-dwell.json', dwell_evidence)
                dwell_timing = inspect_native_dwell(dwell_evidence, visit_evidence['visits'][0])
            record_pid = recorded.pop('pid')
            require(record_pid != baseline_pid and recorded == downloaded and record_wire == wire and record_port == port,
                    'saving the visit or photo changed the map pack or started map traffic')
            phase_pids.add(record_pid)
        if location_watch:
            observed, observed_wire, observed_port = phase_with_location('location', 0.5)
            location = observed.pop('locationEvidence')
            write_json(output / 'foreground-location.json', location)
            location_timing = inspect_location_timing(location, observed['plan']['regionId'])
            require(observed.pop('visitEvidence') == visit_evidence and observed_wire == wire and observed_port == port,
                    'receiving native location changed the visit, photo or map traffic')
            observed_pid = observed.pop('pid')
            require(observed_pid not in phase_pids and observed == downloaded, 'map pack changed during location collection')
            phase_pids.add(observed_pid)

        reopened, offline_wire, reopened_port = phase('offline')
        if offline_visit:
            require(reopened.pop('visitEvidence') == visit_evidence,
                    'the visit, queued entries or attached photo changed after restart')
        require(reopened.pop('pid') not in phase_pids and downloaded == reopened and offline_wire == wire and
                reopened_port == port, 'storage changed after offline relaunch')
        run('xcrun', 'xcresulttool', 'export', 'attachments', '--path', str(output / 'offline.xcresult'),
            '--output-path', str(output / 'offline-attachments'))
        attachments = output / 'offline-attachments'
        product_pixels = visible_product_map(attachments, output) if product_map else None
        colored = product_pixels['savedTileCoverage'] if product_pixels else visible_map(attachments)
        result = {'passed': True, 'regionId': reopened['plan']['regionId'],
                 'zoomRange': [reopened['plan']['minZoom'], reopened['plan']['maxZoom']],
                 'fixtureLocation': 'mac' if fixture else 'embedded',
                 'prepareRequests': 0, 'downloadRequests': len(wire['requests']), 'offlineRender': True,
                 'offlineTileColorPixels': colored, 'tiles': len(reopened['tiles']), 'budget': reopened['budget']}
        if retry_fault:
            result.update(failedTileAttempts=failed_attempts, retryRequests=1,
                          preservedResourceLinks=len(downloaded['resources']), offlineNewMapRequests=0)
            if retry_fault == 'network':
                result.update(truncatedResponses=wire['truncations'])
            else:
                result.update(rejectedTileWrite=True, storageFault=retry_fault)
        if offline_visit:
            result.update(offlineVisits=1, offlinePhotos=1, matchingPhotoAfterRestart=True, offlineNewMapRequests=0)
        if product_pixels:
            result['productMapPixels'] = product_pixels
        if location_watch:
            result['foregroundSimulatorLocation'] = location_timing
        if native_dwell:
            result['foregroundSimulatorDwell'] = dwell_timing
        if symbol_trial:
            colors = {'hangul': ((239, 20, 117), 4), 'icon': ((255, 190, 5), 4)}
            if product_map:
                # The saved layer may be covered by the selected region's 45% mint fill.
                mint = (17, 212, 196)
                for key, (base, _) in list(colors.items()):
                    mixed = tuple(round(0.55 * channel + 0.45 * overlay) for channel, overlay in zip(base, mint))
                    colors[key + 'UnderVisit'] = (mixed, 5)
                counts, _ = screenshot_colors(attachments, 'Product Saved Map With Visit', colors)
                for label in ('Product Boundary Before Toggle', 'Product Boundary After Toggle'):
                    boundary, _ = screenshot_colors(attachments, label, colors)
                    require(max(boundary.values()) < 80, 'the boundary control also contains symbol colors')
            else:
                counts, _ = screenshot_colors(attachments, 'Saved Map After Offline Restart', colors)
            write_json(output / 'offline-symbol-pixels.json', counts)
            require(all(counts[key] + counts.get(key + 'UnderVisit', 0) >= 80 for key in ('hangul', 'icon')),
                    'offline screenshot did not show both the Hangul label and the icon')
            result.update(offlineSymbolPixels=counts, linkedSymbolResources=len(symbols),
                          offlineNewMapRequests=0)
        write_json(output / 'summary.json', result)
    finally:
        if fixture and not stopped:
            fixture.shutdown()
            fixture.server_close()
            server.join(timeout=5)


def main():
    from PIL import Image

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('stage', type=Path)
    parser.add_argument('region_name')
    parser.add_argument('results', type=Path)
    parser.add_argument('--embedded', action='store_true', help='use the bundled server instead of opening a Mac server')
    parser.add_argument('--offline-visit', action='store_true', help='also save a synthetic visit and photo after the fixture stops')
    parser.add_argument('--product-map', action='store_true', help='verify the actual map and region detail routes')
    parser.add_argument('--location-watch', action='store_true', help='verify real foreground collection of simulator locations')
    parser.add_argument('--native-dwell', action='store_true', help='record the visit from simulator locations over five real minutes')
    fault = parser.add_mutually_exclusive_group()
    fault.add_argument('--storage-retry', dest='retry_fault', action='store_const', const='abort',
                       help='abort a tile write and retry the same pack')
    fault.add_argument('--storage-full-retry', dest='retry_fault', action='store_const', const='full',
                       help='force SQLITE_FULL on a tile write without filling the disk, then retry')
    fault.add_argument('--network-retry', dest='retry_fault', action='store_const', const='network',
                       help='cut the synthetic tile response in half until paused, then retry')
    args = parser.parse_args()
    if args.product_map and not args.offline_visit:
        parser.error('the product map trial requires an isolated visit and photo')
    if (args.location_watch or args.native_dwell) and not args.offline_visit:
        parser.error('the location trial requires an isolated visit and photo')
    stage = args.stage.resolve()
    require(stage.parent == (HERE / '.build').resolve(), 'expected an isolated settings build')
    product = stage / 'DerivedData/Build/Products'
    [test_run] = product.glob('MapSettingsQA*.xctestrun')
    app = product / 'Debug-iphonesimulator/TripPainting.app'
    info = plistlib.loads((app / 'Info.plist').read_bytes())
    require(info['CFBundleIdentifier'] == BUNDLE, 'the target is not the settings test app')
    require(not (args.location_watch or args.native_dwell) or 'NSLocationWhenInUseUsageDescription' in info,
            'the build does not include the isolated location trial')
    require(args.embedded == (app / 'SettingsFixtureResources.json').is_file(), 'the build does not match the requested fixture mode')
    catalog = json.loads((stage / 'product-source/data/reviewed-background-map.json').read_bytes())
    resources = pack_resources(catalog)
    area = settings_region(catalog['regions'][0]['regionId'])
    if args.retry_fault:
        require(not args.embedded and len(area['tiles']) == 1 and len(resources) == 5 and
                sum(url.startswith('/sprites/') for url in resources) == 4,
                'retry requires the Mac single-tile settings fixture')
    require(area['name'] == args.region_name, 'selected region does not match the staged catalog')
    output = args.results.resolve()
    output.mkdir(mode=0o700)
    with tempfile.TemporaryDirectory(prefix='tp-map-settings-key-') as directory:
        keys = Path(directory)
        device = str(uuid.UUID(run('xcrun', 'simctl', 'create', f'Trip Painting Settings QA {uuid.uuid4().hex[:8]}', DEVICE, RUNTIME))).upper()
        try:
            run('xcrun', 'simctl', 'boot', device, timeout=60)
            run('xcrun', 'simctl', 'bootstatus', device, '-b', timeout=165)
            if args.offline_visit:
                photo = keys / 'SyntheticTripPhoto.png'
                Image.new('RGB', (32, 24), (24, 188, 91)).save(photo)
                run('xcrun', 'simctl', 'addmedia', device, str(photo), timeout=60)
            if args.embedded:
                verify_tests(test_run, output, device, resources, area,
                             offline_visit=args.offline_visit, product_map=args.product_map,
                             location_watch=args.location_watch, native_dwell=args.native_dwell)
            else:
                make_certificate(keys, 'fixture', 'DNS:' + HOST)
                with Fixture(keys, resources) as fixture:
                    verify_tests(test_run, output, device, resources, area, fixture,
                                 offline_visit=args.offline_visit, product_map=args.product_map,
                                 location_watch=args.location_watch, native_dwell=args.native_dwell,
                                 retry_fault=args.retry_fault)
        finally:
            subprocess.run(['xcrun', 'simctl', 'shutdown', device], check=False, capture_output=True, timeout=60)
            run('xcrun', 'simctl', 'delete', device, timeout=60)
            (output / 'simulator-removed.txt').write_text('yes\n')


if __name__ == '__main__':
    main()
