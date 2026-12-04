"""Synthetic bytes shared by the Mac and the on-device settings fixture."""

import base64
import json
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit
import zlib


sys.path.insert(0, str(Path(__file__).resolve().parent.parent / 'ios'))
from test_tls_exchange import make_certificate

HOST = 'tiles.openfreemap.org'


def require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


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


def stage_embedded_resources(catalog, app):
    resources = pack_resources(json.loads(catalog.read_bytes()))
    with tempfile.TemporaryDirectory(prefix='tp-map-device-identity-') as directory:
        keys = Path(directory)
        make_certificate(keys, 'fixture', 'DNS:' + HOST)
        subprocess.run(['openssl', 'pkcs12', '-export', '-inkey', str(keys / 'fixture.key'),
                        '-in', str(keys / 'fixture.pem'), '-out', str(app / 'SettingsFixture.p12'),
                        '-passout', 'pass:local-fixture'], check=True, capture_output=True)
        shutil.copyfile(keys / 'fixture.der', app / 'SettingsFixture.der')
    (app / 'SettingsFixtureResources.json').write_text(json.dumps({
        path: {'contentType': media, 'body': base64.b64encode(body).decode('ascii')}
        for path, (media, body) in resources.items()
    }, sort_keys=True) + '\n')
