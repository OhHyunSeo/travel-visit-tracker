import json
from pathlib import Path
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import unittest

from settings_fixture import HOST, pack_resources, stage_embedded_resources

HERE = Path(__file__).resolve().parent


@unittest.skipUnless(sys.platform == 'darwin', 'requires the macOS Network and Security frameworks')
class EmbeddedSettingsFixtureTest(unittest.TestCase):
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
