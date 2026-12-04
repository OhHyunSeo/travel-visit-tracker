"""Verify the controlled Android row fixture on host loopback HTTPS."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import http.client
import json
from pathlib import Path
import socket
import ssl
import time

from avd_guest_component import pack_server


STYLE = '/resource/style/sdk'
NORTH = '/resource/tile/9_438_196'
SOUTH = '/resource/tile/9_438_197'
HEADERS = {'User-Agent': 'TripPainting-Android-Map-QA/1', 'Accept-Encoding': 'identity'}


def available_port():
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        return probe.getsockname()[1]


def request(context, port, path):
    connection = http.client.HTTPSConnection('127.0.0.1', port, timeout=25, context=context)
    try:
        connection.request('GET', path, headers=HEADERS)
        response = connection.getresponse()
        payload = response.read(4097)
        if len(payload) > 4096:
            raise ValueError('Synthetic response exceeds its byte reservation')
        return response.status, payload
    finally:
        connection.close()


def wait_for_line(log, line):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if line in log.read_text().splitlines():
            return
        time.sleep(.05)
    raise ValueError(f'Synthetic server did not report {line}')


def require_png(result):
    status, data = result
    if status != 200 or not data.startswith(b'\x89PNG\r\n\x1a\n'):
        raise ValueError('Expected the complete synthetic tile PNG')
    return data


def verify(java, identity, certificate, evidence):
    source = Path(__file__).with_name('sdk-smoke') / 'FixtureStyleServer.java'
    trust = ssl.create_default_context(cadata=ssl.DER_cert_to_PEM_cert(certificate.read_bytes()))
    evidence.mkdir(mode=0o700)

    def server(phase, *, hold):
        port = available_port()
        log = evidence / f'{phase}.log'
        return port, log, pack_server(java, identity, source, port, log, expire_pack=False,
            rn_recovery=True, row_tiles=True, hold_second_row_tile=hold)

    port, _, ordinary = server('ordinary', hold=False)
    with ordinary:
        expected = {path: require_png(request(trust, port, path)) for path in (NORTH, SOUTH)}

    port, log, held = server('release', hold=True)
    with ThreadPoolExecutor(max_workers=1) as clients, held as control:
        waiting = clients.submit(request, trust, port, SOUTH)
        wait_for_line(log, f'HELD_SECOND_TILE path={SOUTH}')
        status, raw_style = request(trust, port, STYLE)
        template = f'https://127.0.0.1:{port}/resource/tile/{{z}}_{{x}}_{{y}}'
        if status != 200 or json.loads(raw_style)['sources']['fixture']['tiles'] != [template]:
            raise ValueError('Style did not remain available while the south tile was withheld')
        if require_png(request(trust, port, NORTH)) != expected[NORTH] or waiting.done():
            raise ValueError('The northern tile was blocked or the southern tile answered too soon')
        if request(trust, port, SOUTH) != (503, b'') or waiting.done():
            raise ValueError('A duplicate bypassed the held southern response')
        control.write(b'release\n')
        control.flush()
        if require_png(waiting.result(timeout=5)) != expected[SOUTH]:
            raise ValueError('The released payload differs from the ordinary fixture')
        if require_png(request(trust, port, SOUTH)) != expected[SOUTH]:
            raise ValueError('The same southern resource was unavailable after release')

    port, log, held = server('closed-control', hold=True)
    with ThreadPoolExecutor(max_workers=1) as clients, held as control:
        waiting = clients.submit(request, trust, port, SOUTH)
        wait_for_line(log, f'HELD_SECOND_TILE path={SOUTH}')
        control.close()
        if waiting.result(timeout=5) != (503, b'') or request(trust, port, SOUTH) != (503, b''):
            raise ValueError('Closing the control pipe released a southern tile')

    port, log, held = server('expired-hold', hold=True)
    with ThreadPoolExecutor(max_workers=1) as clients, held as control:
        waiting = clients.submit(request, trust, port, SOUTH)
        wait_for_line(log, f'HELD_SECOND_TILE path={SOUTH}')
        if waiting.result(timeout=22) != (503, b''):
            raise ValueError('The held tile was served without a release')
        control.write(b'release\n')
        if request(trust, port, SOUTH) != (503, b'') or 'RELEASED_SECOND_TILE' in log.read_text().splitlines():
            raise ValueError('Late release reopened the expired control gate')

    return {'whileHeld': {'styleStatus': 200, 'northStatus': 200, 'southPending': True, 'duplicateStatus': 503},
            'releasedTileSha256': sha256(expected[SOUTH]).hexdigest(),
            'closedControlStatus': 503, 'expiredHoldStatus': 503, 'lateReleaseRejected': True,
            'ordinaryTileHashes': {path: sha256(body).hexdigest()
                for path, body in expected.items()}}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for parameter in ('java', 'identity', 'certificate', 'evidence'):
        parser.add_argument(parameter, type=Path)
    print(json.dumps(verify(**vars(parser.parse_args())), sort_keys=True))
