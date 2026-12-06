"""Put saved synthetic app, relay and HTTPS events on one approximate host clock."""

import argparse
from decimal import Decimal
import json
from pathlib import Path
import re
import sys

sys.path.append(str(Path(__file__).with_name('sdk-smoke')))
from verify_device_capture import LOG_LIMIT, read_bounded


APP_LINE = re.compile(r'^\s*(\d+\.\d+)\s+\d+\s+\d+\s+[A-Z]\s+([^:]+):\s+(.*)$')
RELAY_LINE = re.compile(r'^RELAY_TRACE epochMs=(\d+) connection=(\d+) event=([\w-]+)(?: (.*))?$')
RELAY_DETAIL = re.compile(r'(?:^| )(seq|monoNs|lastWriteNs|bytes)=(-?\d+)(?= |$)')
SERVER_LINE = re.compile(r'^SERVER_TRACE epochMs=(\d+) event=([\w-]+) path=(\S+)$')
PATH = re.compile(r'/resource/(?:style/sdk|tile/9_438_19[67])(?![A-Za-z0-9_./%+-])')


def lines(directory, name, limit=LOG_LIMIT):
    path = directory / name
    return read_bounded(path, limit).decode('utf-8', errors='replace').splitlines() if path.exists() else []


def first_relay_read_end(events):
    relay_closed = set()
    first = {}
    ordered = sorted((event for event in events if 'relaySequence' in event), key=lambda event: event['relaySequence'])
    for event in ordered:
        connection, kind = event['connection'], event['event']
        if kind in ('relay-close-upstream', 'relay-close-client'):
            relay_closed.add(connection)
        if kind in ('client-read-eof', 'upstream-read-eof', 'client-read-failed', 'upstream-read-failed'):
            first.setdefault(connection, {**event, 'beforeRelayClose': connection not in relay_closed})
    return list(first.values())


def trace_clock(directory):
    clock = json.loads(read_bounded(directory / 'trace-clock.json', 4096))
    guest = Decimal(clock['guestUnixSeconds'])
    before, after = clock['hostBeforeUnixNs'], clock['hostAfterUnixNs']
    if not guest.is_finite() or guest <= 0 or before <= 0 or after < before:
        raise ValueError('Invalid guest clock sample')
    return (before + after) // 2 - int(guest * 1_000_000_000), (after - before) / 2_000_000


def timeline(directory):
    offset, half_window_ms = trace_clock(directory)
    events = []
    for line in lines(directory, 'app-transport-trace.log', LOG_LIMIT * 4):
        match = APP_LINE.fullmatch(line)
        if match is None:
            continue
        epoch, tag, message = match.groups()
        kind = message.split(' ', 1)[0]
        path = PATH.search(message)
        if kind not in ('TRANSPORT_READY', 'TRANSPORT_CALL', 'RECOVERY_REPORT') and path is None:
            continue
        event = {'source':'app', 'tag':tag.strip(), 'event':kind if path is None else 'resource-path',
                 'hostEpochMs':(int(Decimal(epoch) * 1_000_000_000) + offset) // 1_000_000}
        if path is not None:
            event['path'] = path[0]
        events.append(event)
    for line in lines(directory, 'relay-connection-trace.log'):
        match = RELAY_LINE.fullmatch(line)
        if match is not None:
            epoch, connection, kind, raw = match.groups()
            event = {'source':'relay', 'event':kind, 'connection':int(connection),
                     'hostEpochMs':int(epoch) + offset // 1_000_000}
            # Historical logs had no ordering fields. Keep their existing event shape.
            details = dict(RELAY_DETAIL.findall(raw or ''))
            if 'seq' in details:
                event['relaySequence'] = int(details.pop('seq'))
                event.update({name: int(value) for name, value in details.items()})
            events.append(event)
    for line in lines(directory, 'server-request-trace.log'):
        match = SERVER_LINE.fullmatch(line)
        if match is not None:
            epoch, kind, path = match.groups()
            if path == 'unknown' or PATH.fullmatch(path):
                events.append({'source':'server', 'event':kind, 'path':path, 'hostEpochMs':int(epoch)})
    events.sort(key=lambda event: event['hostEpochMs'])
    report = {'guestToHostOffsetMs':offset / 1_000_000, 'clockSampleHalfWindowMs':half_window_ms,
              'events':events}
    if any('relaySequence' in event for event in events):
        report['firstRelayReadEnd'] = first_relay_read_end(events)
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('capture', type=Path)
    args = parser.parse_args()
    print(json.dumps(timeline(args.capture), indent=2, sort_keys=True))
