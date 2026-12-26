from http.client import HTTPResponse, IncompleteRead
from importlib import import_module
import json
from pathlib import Path
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import uuid

from settings_fixture import HOST, make_certificate, pack_resources, stage_embedded_resources

HERE = Path(__file__).resolve().parent


class RegionFixtureTest(unittest.TestCase):
    def test_loopback_truncates_only_the_selected_tile_until_resumed(self):
        trial = import_module('run-settings-simulator')
        resources = pack_resources(json.loads((HERE / 'settings-catalog.fixture.json').read_bytes()))
        [tile] = [path for path in resources if not path.startswith('/sprites/')]
        sprite = next(path for path in resources if path.startswith('/sprites/'))
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            make_certificate(root, 'fixture', 'DNS:' + HOST)
            context = ssl.create_default_context(cafile=str(root / 'fixture.pem'))
            context.set_alpn_protocols(['http/1.1'])
            with trial.Fixture(root, resources) as site:
                def get(path):
                    with socket.create_connection(site.server_address, timeout=4) as sock, \
                            context.wrap_socket(sock, server_hostname=HOST) as client:
                        request = '\r\n'.join([f'GET {path} HTTP/1.1', *trial.HEADERS, '', ''])
                        client.sendall(request.encode('ascii'))
                        with HTTPResponse(client) as response:
                            response.begin()
                            return response.read()

                thread = threading.Thread(target=site.serve_forever, daemon=True)
                thread.start()
                try:
                    site.truncate(tile)
                    self.assertEqual(get(sprite), resources[sprite][1])
                    with self.assertRaises(IncompleteRead) as failure:
                        get(tile)
                    body = resources[tile][1]
                    self.assertEqual(failure.exception.partial, body[:len(body) // 2])
                    site.truncate(None)
                    self.assertEqual(get(tile), body)
                    self.assertEqual(site.snapshot(), {
                        'requests': [sprite, tile, tile], 'truncations': 1, 'errors': []})
                finally:
                    site.shutdown()
                    thread.join(timeout=5)

    def test_zoom_eight_tiles_follow_the_selected_public_boundary(self):
        catalog = json.loads((HERE / 'settings-catalog.fixture.json').read_bytes())
        for region_id, expected in (('gb:91817680B43621567480447', {'8/219/98'}),
                                    ('gb:91817680B40148089014896', {'8/218/99', '8/218/100'})):
            with self.subTest(region_id=region_id):
                catalog['regions'][0]['regionId'] = region_id
                resources = pack_resources(catalog)
                paths = {path.split('_pt/')[1].removesuffix('.pbf') for path, (media, _) in resources.items()
                         if media == 'application/x-protobuf'}
                self.assertEqual(paths, expected)
                self.assertEqual(len(resources), len(expected) + 4)


@unittest.skipUnless(sys.platform == 'darwin', 'requires the macOS Network and Security frameworks')
class EmbeddedSettingsFixtureTest(unittest.TestCase):
    def test_interrupted_archive_requires_the_same_id_and_never_overwrites_files(self):
        with tempfile.TemporaryDirectory(prefix='tp-settings-archive-') as temporary:
            root = Path(temporary)
            archive_id = str(uuid.uuid4()).upper()
            documents = root / 'Documents'
            archive = documents / 'settings-archives' / archive_id
            pending = archive.with_suffix('.moving')
            (pending / 'SQLite').mkdir(parents=True)
            (pending / 'SQLite/visit.db-wal').write_bytes(b'prior visit')
            (documents / 'visit-photos').mkdir()
            (documents / 'visit-photos/test.heic').write_bytes(b'prior photo')
            (documents / 'other').write_bytes(b'unrelated')
            (root / '.mapbox').mkdir()
            (root / '.mapbox/cache.db').write_bytes(b'prior map')
            main = root / 'main.swift'
            main.write_text('''import Foundation
let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
do {
  try SettingsArchive.prepare(documents: root.appendingPathComponent("Documents"),
    cache: root.appendingPathComponent(".mapbox"), archiveID: CommandLine.arguments.dropFirst(2).first)
} catch { exit(2) }
''')
            executable = root / 'archive'
            subprocess.run(['xcrun', 'swiftc', '-module-cache-path', root / 'cache',
                            HERE / 'SettingsArchive.swift', main, '-o', executable], check=True, timeout=60)
            for args, expected in [([], 2), ([str(uuid.uuid4()).upper()], 2), ([archive_id], 0),
                                   ([archive_id], 2), ([], 0)]:
                self.assertEqual(subprocess.run([executable, root, *args], timeout=5).returncode, expected)
            self.assertFalse(pending.exists())
            self.assertEqual((archive / 'SQLite/visit.db-wal').read_bytes(), b'prior visit')
            self.assertEqual((archive / 'visit-photos/test.heic').read_bytes(), b'prior photo')
            self.assertEqual((archive / '.mapbox/cache.db').read_bytes(), b'prior map')
            self.assertEqual((documents / 'other').read_bytes(), b'unrelated')

    def test_serves_only_the_reviewed_resources_on_loopback(self):
        with tempfile.TemporaryDirectory(prefix='tp-embedded-settings-test-') as temporary:
            directory = Path(temporary)
            catalog = HERE / 'settings-catalog.fixture.json'
            resources = pack_resources(json.loads(catalog.read_bytes()))
            stage_embedded_resources(catalog, directory)
            main = directory / 'main.swift'
            main.write_text('''import Foundation
let root = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
let server = try SettingsEmbeddedFixture(identity: root.appendingPathComponent("SettingsFixture.p12"),
  leaf: root.appendingPathComponent("SettingsFixture.der"),
  resources: root.appendingPathComponent("SettingsFixtureResources.json"),
  evidence: root.appendingPathComponent("traffic.json"))
let port = try server.start()
try String(port).write(to: root.appendingPathComponent("ready"), atomically: true, encoding: .utf8)
withExtendedLifetime(server) { dispatchMain() }
''')
            executable = directory / 'fixture'
            subprocess.run(['xcrun', 'swiftc', '-swift-version', '6', '-module-cache-path', str(directory / 'cache'),
                            str(HERE / 'SettingsEmbeddedFixture.swift'), str(main), '-o', str(executable)],
                           check=True, timeout=60)
            with subprocess.Popen([str(executable), str(directory)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as server:
                try:
                    self.verify(directory, server, resources)
                finally:
                    if server.poll() is None:
                        server.terminate()
                    server.wait(timeout=5)

    def verify(self, directory, server, resources):
        ready = directory / 'ready'
        deadline = time.monotonic() + 8
        while not ready.is_file() and time.monotonic() < deadline and server.poll() is None:
            time.sleep(0.025)
        self.assertTrue(ready.is_file(), 'the embedded TLS fixture did not start')
        port = int(ready.read_text())
        sockets = subprocess.run(['/usr/sbin/lsof', '-nP', '-a', '-p', str(server.pid), f'-iTCP:{port}',
                                  '-sTCP:LISTEN', '-Fn'], check=True, capture_output=True, text=True).stdout.splitlines()
        self.assertEqual([line for line in sockets if line.startswith('n')], [f'n127.0.0.1:{port}'])
        context = ssl.create_default_context(cadata=ssl.DER_cert_to_PEM_cert((directory / 'SettingsFixture.der').read_bytes()))
        context.set_alpn_protocols(['http/1.1'])

        def request(path, extra=''):
            with context.wrap_socket(socket.create_connection(('127.0.0.1', port), timeout=2), server_hostname=HOST) as connection:
                self.assertEqual(connection.selected_alpn_protocol(), 'http/1.1')
                raw = (f'GET {path} HTTP/1.1\r\nHost: {HOST}\r\nAccept-Encoding: identity\r\nConnection: close\r\n'
                       'User-Agent: TripPaintingOfflineMaps (+https://github.com/OhHyunSeo/travel-visit-tracker)\r\n'
                       f'{extra}\r\n')
                connection.sendall(raw.encode('ascii'))
                with connection.makefile('rb') as reply:
                    return reply.read()

        self.assertEqual(request('/unreviewed'), b'')
        first = next(iter(resources))
        self.assertEqual(request(first, 'Cookie: unexpected\r\n'), b'')
        for path, (content_type, body) in resources.items():
            header, actual = request(path).split(b'\r\n\r\n', 1)
            self.assertTrue(header.startswith(b'HTTP/1.1 200 OK\r\n'))
            self.assertIn(b'Content-Type: ' + content_type.encode(), header)
            self.assertIn(b'Content-Length: ' + str(len(body)).encode(), header)
            self.assertEqual(actual, body)
        self.assertEqual(request(first), b'')
        evidence = json.loads((directory / 'traffic.json').read_bytes())
        self.assertEqual(evidence, {'requests': list(resources), 'rejections': 3})
