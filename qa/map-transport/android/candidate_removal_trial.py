"""Verify the real settings candidate removal in the disposable Android RN fixture."""

import argparse
from contextlib import closing
from hashlib import sha256
import json
from pathlib import Path
import re
import shutil
import sqlite3
import tempfile
import time
from xml.etree import ElementTree

from avd_boot_component import BOOT_VOLUME, boot, with_volume
from avd_guest_component import RN_FIXTURE_PACKAGE, guest_command
from rn_recovery import ACTIVITY, DATABASE, OPERATION_DB, ROW_TILES, TAG, require_server_closed, saved_pack
from capture_device import JOURNAL, require_foreground, running_pid, write_capture
from verify_device_capture import JOURNAL_HEADER, LOG_LIMIT, PNG_LIMIT, read_apk
from verify_pack_reopen import pack_database


CANDIDATE_ID = '7b433638-83b7-4d7b-ae95-63c41f70abcd'
CANDIDATE_OPERATION = '8b433638-83b7-4d7b-ae95-63c41f70abcd'
VISIT_ID = 'a8a4ced7-63fe-4a54-a94a-7475e5f1c984'
VISIT_DB = 'trip-painting-v1.db'
REMOVE_TITLE = '새 지도 버전 취소'
REMOVE_CONFIRMED = '새 지도 버전의 저장 기록을 지웠습니다.'
ACTIVE_TITLE = '배경 지도 저장이 완료됐습니다.'
OBSERVE_TITLE = '시험 저장 상태 읽기'


def encode(value):
    return json.dumps(value, separators=(',', ':'))


def read_database(path):
    return closing(sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True))


def prepare_seed(source, destination, port):
    destination.mkdir(mode=0o700)
    with tempfile.TemporaryDirectory() as temporary:
        snapshot = Path(temporary)
        for name in (DATABASE, OPERATION_DB, OPERATION_DB + '-wal'):
            if (source / name).is_file():
                shutil.copyfile(source / name, snapshot / name)
        with read_database(snapshot / OPERATION_DB) as app:
            [(active_id, raw_metadata, style)] = app.execute(
                'SELECT pack_id, metadata, style_json FROM background_map_operation WHERE slot=1'
            ).fetchall()
        saved_pack(snapshot, port, active_id, row_tiles=True)
        if sha256(style.encode()).hexdigest() != json.loads(raw_metadata)['localStyleSha256']:
            raise ValueError('The archived synthetic style hash differs from the binding')
        shutil.copyfile(snapshot / DATABASE, destination / DATABASE)

    active_metadata = json.loads(raw_metadata)
    candidate_plan = json.loads(active_metadata['plan'])
    candidate_plan['revision']['tileVersion'] = '20261029_120000_pt'
    candidate_metadata = dict(active_metadata, operationId=CANDIDATE_OPERATION, plan=encode(candidate_plan))
    with closing(sqlite3.connect(destination / DATABASE)) as sdk, sdk:
        [(sdk_id, definition, description)] = sdk.execute('SELECT * FROM regions').fetchall()
        wrapper = json.loads(description)
        candidate_description = dict(wrapper, id=CANDIDATE_ID, metadata=encode(candidate_metadata))
        candidate_sdk_id = sdk.execute('INSERT INTO regions(definition, description) VALUES (?, ?)',
            (definition, encode(candidate_description).encode())).lastrowid
        for table, key in (('region_resources', 'resource_id'), ('region_tiles', 'tile_id')):
            sdk.execute(f'INSERT INTO {table} SELECT ?, {key} FROM {table} WHERE region_id=?',
                (candidate_sdk_id, sdk_id))
    seed = {name: {'packId': pack_id, 'metadata': metadata, 'styleJson': style}
            for name, pack_id, metadata in (('active', active_id, active_metadata),
                                           ('candidate', CANDIDATE_ID, candidate_metadata))}
    (destination / 'candidate-seed.json').write_text(encode(seed) + '\n')
    return seed


def contains(layout, text):
    return any(node.get('package') == RN_FIXTURE_PACKAGE and text in (node.get('text'), node.get('content-desc'))
               for node in layout.iter('node'))


def capture_ui(command, directory, phase, check):
    path = '/data/local/tmp/fixture-candidate-removal.xml'
    for attempt in range(4):
        require_foreground(command, ACTIVITY)
        command(2048, 'shell', 'uiautomator', 'dump', path)
        data = command(128 * 1024, 'exec-out', 'cat', path)
        layout = ElementTree.fromstring(data)
        if check(layout):
            break
        if attempt == 3:
            write_capture(directory / f'{phase}-unexpected.xml', data)
            raise ValueError(f'Settings layout did not reach {phase}')
        time.sleep(.4)
    write_capture(directory / f'{phase}.xml', data)
    write_capture(directory / f'{phase}.png', command(PNG_LIMIT, 'exec-out', 'screencap', '-p'))
    return layout


def tap(command, layout, label):
    matches = [node for node in layout.iter('node') if node.get('package') == RN_FIXTURE_PACKAGE
               and node.get('clickable') == 'true' and node.get('enabled') == 'true' and contains(node, label)]
    if len(matches) != 1:
        raise ValueError(f'Expected one enabled settings button for {label}')
    bounds = re.fullmatch(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]', matches[0].get('bounds', ''))
    if not bounds:
        raise ValueError('The settings button had no screen bounds')
    left, top, right, bottom = map(int, bounds.groups())
    if not (0 <= left < right <= 720 and 0 <= top < bottom <= 1280):
        raise ValueError('The settings button is outside the dedicated screen')
    command(512, 'shell', 'input', 'tap', str((left + right) // 2), str((top + bottom) // 2))


def read_log(command, pid):
    return command(LOG_LIMIT, 'logcat', '-d', '--pid', str(pid), '-v', 'threadtime', '-s',
                   TAG + ':I', 'TripProductMapQa:I', 'ReactNativeJS:E', 'AndroidRuntime:E', '*:S')


def check_report(log, phase, seed, candidate):
    contents = log.decode()
    if 'MAP_OFFLINE connected=false' not in contents or 'TRANSPORT_CALL' in contents:
        raise ValueError('The test app was not cache-only or attempted transport')
    reports = re.findall(r'RECOVERY_REPORT calls=0 json=(.+)', contents)
    reports = [json.loads(report) for report in reports]
    [report] = [report for report in reports if report.get('phase') == phase]
    ids = [seed['active']['packId']]
    if candidate:
        ids.append(seed['candidate']['packId'])
    statuses = [{'id': id, 'state': 'complete', 'resources': 3, 'required': 3, 'tiles': 2} for id in ids]
    if report['active'] != ids[0] or report['candidate'] != (ids[1] if candidate else None) or \
            sorted(report['statuses'], key=lambda item: item['id']) != sorted(statuses, key=lambda item: item['id']) or \
            report['visits'] != [VISIT_ID] or report['pass'] is not True:
        raise ValueError(f'Unexpected Android SDK and visit snapshot for {phase}')
    return report


def capture_files(command, directory):
    directory.mkdir(mode=0o700)
    journal = command(JOURNAL_HEADER.size, 'exec-out', 'run-as', RN_FIXTURE_PACKAGE, 'cat', JOURNAL)
    if len(journal) != JOURNAL_HEADER.size:
        raise ValueError('Expected a transport journal with no reservations')
    write_capture(directory / 'budget.journal', journal)
    for name in (f'files/{DATABASE}', f'files/SQLite/{OPERATION_DB}', f'files/SQLite/{VISIT_DB}'):
        for suffix in ('', '-wal'):
            path = name + suffix
            data = command(8 * 1024 * 1024, 'exec-out', 'run-as', RN_FIXTURE_PACKAGE, 'sh', '-c',
                           f'if [ -f {path} ]; then cat {path}; fi')
            if data or not suffix:
                write_capture(directory / Path(path).name, data)


def stop(command):
    command(512, 'shell', 'am', 'force-stop', RN_FIXTURE_PACKAGE)
    if command(128, 'shell', 'pidof', RN_FIXTURE_PACKAGE).strip():
        raise ValueError('The test app did not stop')


def verify_stores(directory, port, seed):
    active = seed['active']
    with read_database(directory / OPERATION_DB) as app, read_database(directory / DATABASE) as sdk, \
            read_database(directory / VISIT_DB) as visits:
        rows = app.execute('SELECT metadata, pack_id, style_json, replacement_metadata, replacement_pack_id, '
                           'replacement_style_json, removal_pending FROM background_map_operation').fetchall()
        expected = (encode(active['metadata']), active['packId'], active['styleJson'], None, None, None, 0)
        if rows != [expected]:
            raise ValueError('Candidate app fields or the active record changed unexpectedly')
        [(region_id, description)] = sdk.execute('SELECT id, description FROM regions').fetchall()
        if json.loads(description)['id'] != active['packId']:
            raise ValueError('MapLibre retained a different pack')
        visit = visits.execute('SELECT id, region_id, started_at, confirmed_at, source FROM visits').fetchall()
        if visit != [(VISIT_ID, json.loads(active['metadata']['plan'])['regionId'],
                      1796270100000, 1796270400000, 'development')]:
            raise ValueError('The synthetic visit changed')
    tiles = pack_database(directory, region_id, port, metadata=description, coordinates=ROW_TILES[0],
                          extra_coordinates=ROW_TILES[1:])
    return {'sdkRegionId': region_id, 'sdkMetadata': json.loads(description), 'tiles': tiles, 'visit': visit[0]}


def capture_removal(key, apk, seed_dir, destination):
    def command(limit, mode, *args, **options):
        return guest_command(key, limit, mode, *args, **options)

    port, _ = read_apk(apk, 128 * 1024**2)
    require_server_closed(port)
    seed = json.loads((seed_dir / 'candidate-seed.json').read_text())
    db = (seed_dir / DATABASE).read_bytes()
    if not 0 < len(db) <= 256 * 1024:
        raise ValueError('Unexpected fixture SDK database size')
    upload = f'set -e; mkdir -p files; test ! -e files/{DATABASE}; '
    upload += f'head -c {len(db)} > files/{DATABASE}; sha256sum files/{DATABASE}'
    digest = command(256, 'exec-out', 'run-as', RN_FIXTURE_PACKAGE, 'sh', '-c', upload, input_data=db)
    if digest.split()[:1] != [sha256(db).hexdigest().encode()]:
        raise ValueError('The uploaded synthetic SDK database did not match the seed')

    def launch(phase):
        response = command(2048, 'shell', 'am', 'start', '-W', '-n', ACTIVITY,
                           '--ez', 'fixture-reopen', 'true', '--ez', 'fixture-product-map', 'true', timeout=25)
        write_capture(destination / f'{phase}-launch.log', response)
        try:
            if b'Status: ok' not in response:
                raise ValueError('The candidate removal activity did not start')
            return running_pid(command, RN_FIXTURE_PACKAGE)
        except ValueError:
            log = command(LOG_LIMIT, 'logcat', '-d', '-v', 'threadtime', '-s', TAG + ':I',
                          'TripProductMapQa:I', 'ReactNativeJS:E', 'AndroidRuntime:E', '*:S')
            write_capture(destination / f'{phase}-launch-diagnostics.log', log)
            raise

    first_pid = launch('initial')
    try:
        before = capture_ui(command, destination, 'before', lambda ui: contains(ui, REMOVE_TITLE))
        startup = check_report(read_log(command, first_pid), 'startup', seed, True)
        tap(command, before, REMOVE_TITLE)
        dialog = capture_ui(command, destination, 'confirmation', lambda ui: contains(ui, '삭제'))
        tap(command, dialog, '삭제')
        after = capture_ui(command, destination, 'after', lambda ui: contains(ui, REMOVE_CONFIRMED)
                           and contains(ui, ACTIVE_TITLE) and not contains(ui, REMOVE_TITLE))
        tap(command, after, OBSERVE_TITLE)
        time.sleep(.5)
        deleted = check_report(read_log(command, first_pid), 'after-delete', seed, False)
    finally:
        write_capture(destination / 'initial.log', read_log(command, first_pid))
        stop(command)
    capture_files(command, destination / 'deleted')
    after_store = verify_stores(destination / 'deleted', port, seed)
    second_pid = launch('reopened')
    try:
        if first_pid == second_pid:
            raise ValueError('The fixture did not restart in a separate process')
        capture_ui(command, destination, 'reopened', lambda ui: contains(ui, ACTIVE_TITLE)
                   and contains(ui, OBSERVE_TITLE) and not contains(ui, REMOVE_TITLE))
        reopened = check_report(read_log(command, second_pid), 'startup', seed, False)
    finally:
        write_capture(destination / 'reopened.log', read_log(command, second_pid))
        stop(command)
    capture_files(command, destination / 'restarted')
    if after_store != verify_stores(destination / 'restarted', port, seed) or \
            (destination / 'deleted/budget.journal').read_bytes() != (destination / 'restarted/budget.journal').read_bytes():
        raise ValueError('The active SDK content or journal changed on restart')
    with read_database(seed_dir / DATABASE) as sdk:
        expected_tiles = sdk.execute('SELECT z,x,y,data FROM tiles ORDER BY z,x,y').fetchall()
    hashes = [(list(tile[:3]), sha256(tile[3]).hexdigest()) for tile in expected_tiles]
    if hashes != [(list(tile['coordinates']), tile['sha256']) for tile in after_store['tiles']['tiles']]:
        raise ValueError('The shared tile payloads differed from the original seed')
    require_server_closed(port)
    return {'firstPid': first_pid, 'reopenedPid': second_pid, 'startup': startup, 'deleted': deleted,
            'reopened': reopened, 'activeTileHashes': hashes, 'visitPreserved': True,
            'transportCalls': 0, 'requestReservations': 0}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    prepare = commands.add_parser('prepare')
    prepare.add_argument('source', type=Path)
    prepare.add_argument('destination', type=Path)
    prepare.add_argument('port', type=int)
    run = commands.add_parser('run')
    run.add_argument('sdk', type=Path)
    run.add_argument('apk', type=Path)
    run.add_argument('expected_hash')
    run.add_argument('seed', type=Path)
    run.add_argument('destination', type=Path)
    args = parser.parse_args()
    if args.command == 'prepare':
        prepare_seed(args.source, args.destination, args.port)
    else:
        if not re.fullmatch(r'[0-9a-f]{64}', args.expected_hash):
            parser.error('Supply the verified fixture APK hash')
        _, apk_hash = read_apk(args.apk, 128 * 1024**2)
        if apk_hash != args.expected_hash:
            parser.error('The dedicated fixture APK differs from the recorded hash')
        args.destination.mkdir(mode=0o700)
        result = with_volume(size=BOOT_VOLUME, volume_check=lambda root: boot(
            root, args.sdk.resolve(strict=True), probe_adb=True, fixture_apk=args.apk.resolve(strict=True),
            expected_hash=args.expected_hash, rn_candidate_removal=(args.seed, args.destination),
        ))
        print(json.dumps(result, sort_keys=True))
        raise SystemExit(0 if 'rnCandidateRemoval' in result['volumeCheck'] else 2)
