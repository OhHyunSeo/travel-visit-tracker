"""Synthetic bytes shared by the Mac and the on-device settings fixture."""

import base64
from functools import lru_cache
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


def square_png(size, pixel):
    def chunk(kind, body):
        return struct.pack('>I', len(body)) + kind + body + struct.pack('>I', zlib.crc32(kind + body))

    scanlines = (b'\0' + pixel * size) * size
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(scanlines)) + chunk(b'IEND', b''))


def symbol_fonts():
    # Fully local 256-codepoint pages in MapLibre Native ios-v6.31.0's
    # glyphRangeIsEntirelyLocallyGenerated. Partial pages are still downloaded.
    local_pages = {0x11, 0x30, 0xf9, *range(0x32, 0x4d), *range(0x4e, 0xa4), *range(0xac, 0xd7)}
    resources = {}
    for page in range(256):
        if page in local_pages:
            continue
        span = f'{page * 256}-{page * 256 + 255}'
        # The only label is Hangul. The other pages legitimately contain no fixture glyphs.
        stack = protobuf_bytes(1, b'Noto Sans Regular') + protobuf_bytes(2, span.encode('ascii'))
        resources[f'/fonts/Noto%20Sans%20Regular/{span}.pbf'] = ('application/x-protobuf', protobuf_bytes(1, stack))
    return resources


@lru_cache(maxsize=32)
def settings_region(region_id):
    here = Path(__file__).resolve().parent
    project = here.parents[2]
    local_node = project / '.tooling/node_modules/.bin/node'
    result = subprocess.run([str(local_node) if local_node.exists() else 'node', '--import', 'tsx',
                             str(here / 'settings-region.mts'), region_id], cwd=project / 'travel_visit_tracker',
                            check=True, capture_output=True, text=True, timeout=15)
    return json.loads(result.stdout)


def pack_resources(catalog):
    style = json.loads(catalog['rawStyle'])
    tile = json.loads(catalog['rawTileJson'])
    sprite, vector = urlsplit(style['sprite']), urlsplit(tile['tiles'][0])
    require(all(url.scheme == 'https' and url.netloc == HOST and not url.query and not url.fragment
                for url in (sprite, vector)), 'unexpected fixture resource URLs')
    require(len(catalog['regions']) == 1 and catalog['regions'][0]['minZoom'] == 8, 'wrong synthetic settings region')
    region = settings_region(catalog['regions'][0]['regionId'])
    geometry = b''.join(varint(x) for x in (9, 0, 0, 26, 8192, 0, 0, 8192, 8191, 0, 15))
    feature = varint(24) + varint(3) + protobuf_bytes(4, geometry)
    layer = protobuf_bytes(1, b'land') + protobuf_bytes(2, feature) + varint(40) + varint(4096) + b'\x78\x02'

    tile_body = protobuf_bytes(3, layer)
    symbols = any(item['id'] == 'qa-symbols' for item in style['layers'])
    resources = symbol_fonts() if symbols else {}
    if symbols:
        require(region['regionId'] == 'gb:91817680B43621567480447', 'symbol fixture uses the Sokcho viewport')
        # One MVT Point at the center of the selected Sokcho viewport in tile 8/219/98.
        point = varint(9) + varint(2 * 1596) + varint(2 * 2454)
        feature = b'\x18\x01' + protobuf_bytes(4, point)
        places = protobuf_bytes(1, b'qa-place') + protobuf_bytes(2, feature) + b'\x28\x80\x20\x78\x02'
        tile_body += protobuf_bytes(3, places)
    for tile in region['tiles']:
        resources[vector.path.replace('{z}/{x}/{y}', tile)] = ('application/x-protobuf', tile_body)
    for scale, ratio in (('', 1), ('@2x', 2)):
        size = 20 * ratio if symbols else 256
        pixel = bytes((255, 190, 5, 255)) if symbols else bytes(4)
        index = {'qa-mark': dict(width=size, height=size, x=0, y=0, pixelRatio=ratio)} if symbols else {}
        resources[sprite.path + scale + '.png'] = ('image/png', square_png(size, pixel))
        resources[sprite.path + scale + '.json'] = ('application/json', json.dumps(index).encode())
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
