"""Measure pause and one explicit resume in the isolated Android RN row fixture."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from decimal import Decimal
import json
from pathlib import Path
import re
import time
from xml.etree import ElementTree

from avd_boot_component import BOOT_VOLUME, boot, with_volume
from avd_guest_component import FIXTURE_RELAY_PATH, RN_FIXTURE_PACKAGE, guest_command, pack_server, stage_relay
from candidate_removal_trial import capture_ui, contains, tap
from pack_preparation_trace import SERVER_LINE, lines, trace_clock
from rn_recovery import (ACTIVITY, DATABASE, OPERATION_DB, ROW_TILES, capture_trace_clock,
                         require_server_closed, saved_pack, sqlite_rows)
from capture_device import JOURNAL, require_foreground, running_pid, write_capture
from verify_device_capture import JOURNAL_HEADER, JOURNAL_RECORD, LOG_LIMIT, PNG_LIMIT, check_journal, read_apk
from verify_pack_reopen import pack_database


NORTH = '/resource/tile/9_438_196'
SOUTH = '/resource/tile/9_438_197'
STYLE = '/resource/style/sdk'
START_FLAG = 'qa-start-held-tile'
PAUSE_FLAG = 'qa-pause-held-tile'
RESUME_FLAG = 'qa-resume-held-tile'
QUIET_SECONDS = 0.75
STOP_TITLE = '배경 지도 다운로드 중지'
RESUME_TITLE = '배경 지도 이어받기'
COMPLETE_TITLE = '배경 지도 저장이 완료됐습니다.'
LOG_LINE = re.compile(r'^\s*(\d+\.\d+)\s+\d+\s+\d+\s+I\s+([^:]+):\s+(.*)$')
RELAY_LINE = re.compile(r'^RELAY_TRACE epochMs=(\d+) connection=(\d+) event=([\w-]+)', re.M)


def wait_until(read, timeout, label):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = read()
        if value:
            return value
        time.sleep(.05)
    raise ValueError(f'Timed out waiting for {label}')


def logcat(command, pid):
    return command(LOG_LIMIT, 'logcat', '-d', '--pid', str(pid), '-v', 'epoch', '-s',
                   'TripMapRnFixture:I', 'TripProductMapQa:I', 'ReactNativeJS:E', 'AndroidRuntime:E', '*:S')


def app_events(data, *, preserve_error=False):
    calls, reports = [], {}
    for line in data.decode().splitlines():
        entry = LOG_LINE.fullmatch(line)
        if entry is None:
            continue
        epoch, tag, message = entry.groups()
        if tag == 'TripProductMapQa' and message == 'TRANSPORT_CALL':
            calls.append(Decimal(epoch))
        if tag == 'TripMapRnFixture' and message.startswith('RECOVERY_REPORT '):
            count, payload = message.removeprefix('RECOVERY_REPORT calls=').split(' json=', 1)
            report = json.loads(payload)
            phase = report['phase']
            if phase == 'error' and not preserve_error:
                raise ValueError(report['error'])
            if phase in reports:
                raise ValueError(f'Duplicate app report for {phase}')
            reports[phase] = (Decimal(epoch), int(count), report)
    return calls, reports


def check_phase(report, phase, calls, state, tiles, pack_id=None):
    _, count, snapshot = report
    if (count, snapshot['phase'], snapshot['state'], snapshot['tiles'], snapshot['resources'], snapshot['required']) != (
        calls, phase, state, tiles, tiles + 1, 3
    ) or (pack_id is not None and snapshot['packId'] != pack_id):
        raise ValueError(f'Unexpected app and SDK status for {phase}: {snapshot}')
    return snapshot['packId']


def ready_without_download(data):
    calls, reports = app_events(data)
    if calls or reports.keys() - {'ready'} or ('ready' in reports and reports['ready'][1] != 0):
        raise ValueError('The fixture started downloading before the host command')
    return 'ready' in reports


@contextmanager
def arm_download(wait_for_app, server, ready_relay, start_download):
    wait_for_app()
    with server:
        relay = ready_relay()
        start_download()
        yield relay


def server_paths(path):
    return re.findall(r'^SERVER_TRACE .*?event=request path=(\S+)$', path.read_text(), re.M)


def held_connection(data):
    events = [(Decimal(epoch) / 1000, int(connection), event)
              for epoch, connection, event in RELAY_LINE.findall(data.decode())]
    accepted = {number for _, number, event in events if event == 'accepted'}
    completed = {number for _, number, event in events if event == 'completed'}
    if accepted != {1, 2, 3} or not completed < accepted or len(completed) != 2:
        return None
    [pending] = accepted - completed
    endings = [(epoch, event) for epoch, number, event in events if pending == number and
               (event.endswith('-read-eof') or event.endswith('-read-failed') or event.startswith('relay-close'))]
    return (pending, endings[0][0]) if endings and endings[0][1] in ('client-read-eof', 'client-read-failed') else None


def stop_command_interval(raw):
    match = re.fullmatch(r'(\d+\.\d{1,9})\n(\d+\.\d{1,9})\nexit=(\d+)\n?', raw)
    if match is None:
        return None
    start, finish, code = match.groups()
    start_ns, finish_ns = (int(Decimal(value) * 1_000_000_000) for value in (start, finish))
    if not 0 < start_ns <= finish_ns:
        return None
    return {'startGuestEpochNs': start_ns, 'finishGuestEpochNs': finish_ns, 'exitCode': int(code)}


def timed_settings_stop(command, layout, destination):
    def measure_input(limit, mode, _program, _subcommand, x, y):
        script = 'date +%s.%N; input tap "$1" "$2"; result=$?; date +%s.%N; printf "exit=%s\\n" "$result"'
        raw = command(limit, mode, 'sh', '-c', script, 'sh', x, y)
        write_capture(destination / 'settings-stop-command.log', raw)
        interval = stop_command_interval(raw.decode('ascii', errors='replace'))
        if interval is None or interval['exitCode'] != 0:
            raise ValueError('The settings stop command did not report a timed successful dispatch')

    tap(measure_input, layout, STOP_TITLE)


def settings_pause_timeline(directory):
    app_log = '\n'.join(lines(directory, 'before-resume-app.log')).encode()
    calls, reports = app_events(app_log, preserve_error=True)
    events = [{'source': 'app', 'event': 'transport-call', 'guestEpochNs': int(epoch * 1_000_000_000)}
              for epoch in calls]
    for phase in ('before-pause', 'paused', 'error'):
        if phase in reports:
            epoch, _, report = reports[phase]
            events.append({'source': 'app', 'event': phase, 'guestEpochNs': int(epoch * 1_000_000_000),
                           **{key: report[key] for key in ('packId', 'state', 'tiles', 'error') if key in report}})
    stop = stop_command_interval('\n'.join(lines(directory, 'settings-stop-command.log', 512)))
    if stop is not None:
        for edge in ('start', 'finish'):
            events.append({'source': 'guest-input', 'event': f'stop-{edge}', 'guestEpochNs': stop[f'{edge}GuestEpochNs']})

    relay_log = '\n'.join(lines(directory, 'before-resume-relay-trace.log'))
    for epoch_ms, connection, kind in RELAY_LINE.findall(relay_log):
        if kind in ('completed', 'failed') or '-read-' in kind or kind.startswith('relay-close-'):
            events.append({'source': 'relay', 'event': kind, 'connection': int(connection),
                           'guestEpochNs': int(epoch_ms) * 1_000_000})
    try:
        offset, half_window_ms = trace_clock(directory)
    except (OSError, ValueError, ArithmeticError, KeyError, TypeError):
        offset, half_window_ms = None, None
    https = []
    for line in lines(directory, 'before-resume-server-trace.log'):
        match = SERVER_LINE.fullmatch(line)
        if match is None:
            continue
        epoch_ms, kind, path = match.groups()
        if kind in ('request', 'response') and path in (NORTH, SOUTH):
            event = {'source': 'https', 'event': kind, 'path': path, 'hostEpochMs': int(epoch_ms)}
            if offset is not None:
                events.append({**event, 'guestEpochNs': int(epoch_ms) * 1_000_000 - offset})
            https.append(event)
    return {'events': sorted(events, key=lambda event: event['guestEpochNs']),
            'stopCommand': stop, 'httpsTileEvents': https, 'httpsClockSampleHalfWindowMs': half_window_ms}


def guest_journal(command, tile_attempts):
    expected = JOURNAL_HEADER.size + (1 + tile_attempts) * JOURNAL_RECORD.size
    return command(expected, 'exec-out', 'run-as', RN_FIXTURE_PACKAGE, 'cat', JOURNAL)


def capture_stores(command, directory, tile_attempts):
    directory.mkdir(mode=0o700)
    journal = directory / 'budget.journal'
    write_capture(journal, guest_journal(command, tile_attempts))
    check_journal(journal, raster_tile=True, tile_count=tile_attempts)
    for name in (f'files/{DATABASE}', f'files/SQLite/{OPERATION_DB}'):
        for suffix in ('', '-wal'):
            location = name + suffix
            data = command(256 * 1024, 'exec-out', 'run-as', RN_FIXTURE_PACKAGE, 'sh', '-c',
                           f'if [ -f {location} ]; then cat {location}; fi')
            if data or not suffix:
                write_capture(directory / Path(location).name, data)
    return journal.read_bytes()


def verify_partial(directory, port, pack_id):
    [(metadata, installed_id)] = sqlite_rows(directory / OPERATION_DB,
        'SELECT metadata,pack_id FROM background_map_operation WHERE slot=1')
    [(region, description)] = sqlite_rows(directory / DATABASE, 'SELECT id,description FROM regions')
    pack = json.loads(description)
    if installed_id != pack_id or pack['id'] != pack_id or json.loads(pack['metadata']) != json.loads(metadata):
        raise ValueError('The partial region and app binding are different')
    partial = pack_database(directory, region, port, metadata=description, coordinates=ROW_TILES[0])
    return region, description, partial


def capture_pause_resume(key, apk, relay, java, identity, destination, settings=False, stop_layout=None):
    def command(limit, mode, *args, timeout=15):
        return guest_command(key, limit, mode, *args, timeout=timeout)

    def flag(name):
        reply = command(256, 'shell', 'run-as', RN_FIXTURE_PACKAGE, 'sh', '-c',
                        f'set -e; test ! -e files/{name}; touch files/{name}; printf set')
        if reply != b'set':
            raise ValueError(f'Could not set the owned {name} control')

    def launch(phase, *extras):
        raw = command(4096, 'shell', 'am', 'start', '-W', '-n', ACTIVITY, *extras, timeout=25)
        write_capture(destination / f'{phase}-launch.log', raw)
        if b'Status: ok' not in raw:
            raise ValueError('The pause trial activity did not start')
        return running_pid(command, RN_FIXTURE_PACKAGE)

    prechecked_stop = stop_layout.read_bytes() if stop_layout else None
    stop_target = ElementTree.fromstring(prechecked_stop) if prechecked_stop is not None else None

    def send_action(phase, title, marker):
        if not settings:
            flag(marker)
            return
        if title == STOP_TITLE and stop_target is not None:
            # Full UIAutomator dumps may wait for idle. Keep that wait outside the held response.
            require_foreground(command, ACTIVITY)
            screen = command(PNG_LIMIT, 'exec-out', 'screencap', '-p')
            timed_settings_stop(command, stop_target, destination)
            write_capture(destination / 'settings-stop-target.xml', prechecked_stop)
            write_capture(destination / f'{phase}.png', screen)
            return
        layout = capture_ui(command, destination, phase, lambda tree: contains(tree, title))
        if title == STOP_TITLE:
            timed_settings_stop(command, layout, destination)
        else:
            tap(command, layout, title)

    def stop():
        command(512, 'shell', 'am', 'force-stop', RN_FIXTURE_PACKAGE)
        if command(128, 'shell', 'pidof', RN_FIXTURE_PACKAGE).strip():
            raise ValueError('The fixture process did not stop')

    def start_relay(executor, phase, port, multi=False):
        log_path = f'/data/local/tmp/qa-pause-{phase}-relay.log'
        trace_path = f'/data/local/tmp/qa-pause-{phase}-trace.log'
        script = (f'TRIP_ANDROID_FIXTURE_TRACE=1 CLASSPATH={FIXTURE_RELAY_PATH} app_process /system/bin '
                  f'FixtureLoopbackRelay {port}' + (' --multi-zoom' if multi else '') +
                  f' > {log_path} 2> {trace_path}; cat {log_path}')
        task = executor.submit(command, LOG_LIMIT, 'shell', 'sh', '-c', script, timeout=38)
        wait_until(lambda: command(LOG_LIMIT, 'shell', 'sh', '-c',
                   f'if [ -f {log_path} ]; then cat {log_path}; fi') == f'RELAY_READY port={port}\n'.encode(),
                   6, f'{phase} relay')
        return task, lambda: command(LOG_LIMIT, 'exec-out', 'cat', trace_path)

    port, _ = read_apk(apk, 128 * 1024**2)
    require_server_closed(port)
    stage_relay(key, relay, raster_tile=True, multi_zoom=True)
    source = Path(__file__).with_name('sdk-smoke') / 'FixtureStyleServer.java'
    first_requests = destination / 'before-resume-server-trace.log'
    first_log = destination / 'before-resume-server.log'
    pid = launch('initial')

    def wait_for_app():
        try:
            wait_until(lambda: ready_without_download(logcat(command, pid)), 25, 'prepared app')
        finally:
            write_capture(destination / 'ready-app.log', logcat(command, pid))

    def start_download():
        if not ready_without_download(logcat(command, pid)) or server_paths(first_requests):
            raise ValueError('The app or HTTPS server was active before the start command')
        if settings:
            capture_trace_clock(command, destination)
        flag(START_FLAG)

    with ThreadPoolExecutor(max_workers=1) as executor:
        server = pack_server(java, identity, source, port, first_log, expire_pack=False, rn_recovery=True,
                             row_tiles=True, trace_path=first_requests, hold_second_row_tile=True)
        with arm_download(wait_for_app, server, lambda: start_relay(executor, 'initial', port, multi=True),
                          start_download) as (first_relay, trace):
            try:
                wait_until(lambda: f'HELD_SECOND_TILE path={SOUTH}' in first_log.read_text().splitlines(),
                           8, 'the withheld southern response')
                if settings:
                    wait_until(lambda: app_events(logcat(command, pid))[1].get('before-pause'),
                               1, 'one completed tile before tapping settings')
                send_action('settings-before-pause', STOP_TITLE, PAUSE_FLAG)
                try:
                    paused = wait_until(lambda: app_events(logcat(command, pid))[1].get('paused'), 4, 'SDK pause')
                finally:
                    if settings:
                        write_capture(destination / 'settings-after-pause.png',
                                      command(PNG_LIMIT, 'exec-out', 'screencap', '-p'))
                initial_data = logcat(command, pid)
                calls, phases = app_events(initial_data)
                pack = check_phase(paused, 'paused', 3, 'inactive', 1)
                check_phase(phases['before-pause'], 'before-pause', 3, 'active', 1, pack)
                if len(calls) != 3 or not 0 <= paused[0] - min(calls[-2:]) < 5:
                    raise ValueError('The SDK did not pause within five seconds of both tile calls')
                first_journal = capture_stores(command, destination / 'paused', 2)
                requests = server_paths(first_requests)
                time.sleep(QUIET_SECONDS)
                quiet_data = logcat(command, pid)
                held_trace = trace()
                write_capture(destination / 'paused-relay-trace.log', held_trace)
                write_capture(destination / 'paused-app.log', quiet_data)
                if (sorted(requests) != sorted((STYLE, NORTH, SOUTH)) or requests != server_paths(first_requests)
                        or app_events(quiet_data)[0] != calls or guest_journal(command, 2) != first_journal
                        or f'SERVED_TILE path={SOUTH}' in first_log.read_text()):
                    raise ValueError('Requests, reservations or the withheld body changed during pause')
                cancellation = held_connection(held_trace)
                if cancellation is None:
                    raise ValueError('The sole held connection did not close from the app side before server shutdown')
                cancelled, cancelled_epoch = cancellation
                if not 0 <= cancelled_epoch - min(calls[-2:]) < 5:
                    raise ValueError('The held connection did not close within the existing client deadline')
            finally:
                try:
                    write_capture(destination / 'before-resume-app.log', logcat(command, pid))
                finally:
                    write_capture(destination / 'before-resume-relay-trace.log', trace())
                    if settings:
                        timeline = settings_pause_timeline(destination)
                        write_capture(destination / 'settings-pause-timeline.json', json.dumps(timeline, indent=2).encode())
        write_capture(destination / 'before-resume-relay.log', first_relay.result(timeout=30))

    require_server_closed(port)
    partial_id, partial_description, partial = verify_partial(destination / 'paused', port, pack)
    resumed_requests = destination / 'resumed-server-trace.log'
    resumed_log = destination / 'resumed-server.log'
    with ThreadPoolExecutor(max_workers=1) as executor:
        with pack_server(java, identity, source, port, resumed_log, expire_pack=False, rn_recovery=True,
                         row_tiles=True, trace_path=resumed_requests):
            second_relay, _ = start_relay(executor, 'resumed', port)
            if running_pid(command, RN_FIXTURE_PACKAGE) != pid:
                raise ValueError('The app process changed before explicit resume')
            send_action('settings-before-resume', RESUME_TITLE, RESUME_FLAG)
            try:
                resumed = wait_until(lambda: app_events(logcat(command, pid))[1].get('resumed'), 8, 'SDK resume')
                check_phase(resumed, 'resumed', 4, 'complete', 2, pack)
            finally:
                write_capture(destination / 'resumed-app.log', logcat(command, pid))
            relay_log = second_relay.result(timeout=12)
            write_capture(destination / 'resumed-relay.log', relay_log)
            if (server_paths(resumed_requests) != [SOUTH] or f'SERVED_TILE path={SOUTH}' not in resumed_log.read_text()
                    or not re.search(rb'(?m)^RELAY_COMPLETE forwarded=[1-9]\d*$', relay_log)):
                raise ValueError('Resume did not complete exactly one southern tile request through its relay')
    require_server_closed(port)
    stop()
    completed_journal = capture_stores(command, destination / 'completed', 3)
    if not completed_journal.startswith(first_journal) or len(completed_journal) - len(first_journal) != JOURNAL_RECORD.size:
        raise ValueError('Resume did not preserve all reservations and add exactly one')
    complete_id, complete_description, complete = saved_pack(destination / 'completed', port, pack, row_tiles=True)
    if ((partial_id, partial_description, partial['styleSha256'], partial['tileSha256']) !=
            (complete_id, complete_description, complete['styleSha256'], complete['tiles'][0]['sha256'])):
        raise ValueError('Resume changed the SDK region, style or existing northern tile')

    restored = launch('reopened', '--ez', 'fixture-reopen', 'true', '--ez', 'fixture-product-map', 'true')
    try:
        if restored == pid:
            raise ValueError('Restart did not create a new app process')
        reopened = wait_until(lambda: app_events(logcat(command, restored))[1].get('reopened'), 8, 'offline restart')
        check_phase(reopened, 'reopened', 0, 'complete', 2, pack)
        if settings:
            if any(phase[2].get('settings') is not True for phase in (paused, resumed, reopened)):
                raise ValueError('The reports did not come from the settings trial')
            capture_ui(command, destination, 'settings-reopened', lambda tree: contains(tree, COMPLETE_TITLE))
    finally:
        write_capture(destination / 'reopened-app.log', logcat(command, restored))
        stop()
    if (capture_stores(command, destination / 'reopened', 3) != completed_journal or
            saved_pack(destination / 'reopened', port, pack, row_tiles=True) != (complete_id, complete_description, complete)):
        raise ValueError('Restart changed the completed pack or journal')
    return {'packId': pack, 'pids': [pid, restored], 'heldConnection': cancelled,
            'pauseSecondsAfterEarlierTileCall': float(paused[0] - min(calls[-2:])), 'quietSeconds': QUIET_SECONDS,
            'cancellationSecondsFromFirstTileCall': float(cancelled_epoch - min(calls[-2:])),
            'tileCounts': [1, 2, 2], 'reservations': [3, 4, 4], 'resumedRequests': [SOUTH], 'reopenedCalls': 0,
            **({'settingsControls': True} if settings else {})}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('sdk', type=Path)
    parser.add_argument('apk', type=Path)
    parser.add_argument('expected_hash')
    parser.add_argument('--settings', action='store_true')
    parser.add_argument('--stop-layout', type=Path, help='Saved stop-button layout from the same settings APK')
    for name in ('relay', 'java', 'identity', 'destination'):
        parser.add_argument(name, type=Path)
    args = parser.parse_args()
    if args.stop_layout and (not args.settings or not args.stop_layout.is_file()):
        parser.error('--stop-layout needs --settings and an existing layout file')
    _, digest = read_apk(args.apk, 128 * 1024**2)
    if digest != args.expected_hash:
        parser.error('The signed fixture APK did not match its pinned hash')
    args.destination.mkdir(mode=0o700)
    result = with_volume(size=BOOT_VOLUME, volume_check=lambda root: boot(
        root, args.sdk.resolve(strict=True), probe_adb=True, fixture_apk=args.apk.resolve(strict=True),
        expected_hash=digest, rn_pause_resume=(args.relay, args.java, args.identity, args.destination, args.settings, args.stop_layout),
    ))
    print(json.dumps(result, sort_keys=True))
    raise SystemExit(0 if 'rnPauseResume' in result['volumeCheck'] else 2)
