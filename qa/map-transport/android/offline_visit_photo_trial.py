"""Run the P3-04 visit and photo continuation on the owned offline RN row fixture."""

from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import re
import sqlite3
import time
from xml.etree import ElementTree

from PIL import Image, ImageDraw

from avd_guest_component import RN_FIXTURE_PACKAGE, guest_command
from candidate_removal_trial import capture_ui, contains, tap
from capture_device import running_pid, write_capture
from product_map_trial import UI_LIMIT, capture_product_map
from rn_recovery import (ACTIVITY, capture_app_report, capture_guest_network, capture_saved_files,
                         guest_is_in_airplane_mode, require_server_closed, rn_report, saved_pack,
                         verify_captured_bounds, verify_saved_style)
from verify_device_capture import LOG_LIMIT, PNG_LIMIT, read_bounded


REGION = 'gb:91817680B50485812736392'
VISIT_DB = 'trip-painting-v1.db'
FIXTURE_PHOTO = 'trip-offline-qa.png'
PHOTO_TITLE = '이 지역에 사진 붙이기'
PHOTO_LABEL = '이 지역의 추억 사진'
PHOTO_PATH = re.compile(r'visit-photos/[0-9a-f-]{36}\.(?:png|jpg|jpeg|webp)')
PICKER_PACKAGE = re.compile(r'com\.(?:google\.)?android\.(?:providers\.media\.module|photopicker)')


def synthetic_photo():
    image = Image.new('RGB', (96, 96), '#11d4c4')
    draw = ImageDraw.Draw(image)
    draw.rectangle((24, 24, 71, 71), fill='#ff9b4a')
    draw.rectangle((40, 40, 55, 55), fill='#0b191a')
    buffer = BytesIO()
    image.save(buffer, format='PNG')
    return buffer.getvalue()


PHOTO = synthetic_photo()


def mark(command, name):
    status = command(256, 'shell', 'run-as', RN_FIXTURE_PACKAGE, 'sh', '-c',
        f'set -e; test ! -e files/{name}; touch files/{name}; printf marked')
    if status != b'marked':
        raise ValueError(f'Could not arm {name} in the isolated app')


def write_fixture_photo(key):
    uploaded = guest_command(key, 256, 'exec-out', 'run-as', RN_FIXTURE_PACKAGE, 'sh', '-c',
        f'set -e; test ! -e files/qa-offline-photo.png; head -c {len(PHOTO)} > files/qa-offline-photo.png; '
        'sha256sum files/qa-offline-photo.png', input_data=PHOTO)
    if not uploaded.startswith(sha256(PHOTO).hexdigest().encode() + b' '):
        raise ValueError('The synthetic photo bytes did not reach the isolated app')

def photo_row_id(output, pending):
    name = re.escape(FIXTURE_PHOTO)
    match = re.fullmatch(
        rf'Row: 0 _id=([1-9]\d*), _display_name={name}, mime_type=image/png, is_pending={pending}',
        output.decode('ascii', errors='replace').strip(),
    )
    return match.group(1) if match else None


def stage_photo(command, destination):
    collection = 'content://media/external_primary/images/media'
    query_args = ('content', 'query', '--uri', collection,
                  '--projection', '_id:_display_name:mime_type:is_pending',
                  '--where', f"_display_name='{FIXTURE_PHOTO}'")
    # The content CLI uses an escaped colon inside the Bundle key.
    pending_key = r'android\:query-arg-match-pending'
    before = command(4096, 'shell', *query_args, '--extra', f'{pending_key}:i:1')
    write_capture(destination / 'media-before-insert.log', before)
    if before.strip() != b'No result found.':
        return False
    insert = command(4096, 'shell', 'content', 'insert', '--uri', collection,
                     '--bind', f'_display_name:s:{FIXTURE_PHOTO}', '--bind', 'mime_type:s:image/png',
                     '--bind', 'relative_path:s:Pictures/', '--bind', 'is_pending:i:1')
    write_capture(destination / 'media-insert.log', insert)
    pending = command(4096, 'shell', *query_args, '--extra', f'{pending_key}:i:3')
    write_capture(destination / 'media-pending-query.log', pending)
    row_id = photo_row_id(pending, 1)
    if row_id is None:
        return False
    item = collection + '/' + row_id
    # Pipe the already verified owned file locally so the Android provider receives EOF.
    copied = command(4096, 'shell', 'sh', '-c',
        f'run-as {RN_FIXTURE_PACKAGE} cat files/qa-offline-photo.png | content write --uri {item}')
    write_capture(destination / 'media-write.log', copied)
    data = command(4096, 'exec-out', 'content', 'read', '--uri', item)
    if data != PHOTO:
        return False
    update = command(4096, 'shell', 'content', 'update', '--uri', item, '--bind', 'is_pending:i:0')
    write_capture(destination / 'media-published.log', update)
    visible = command(4096, 'shell', *query_args)
    write_capture(destination / 'media-visible-query.log', visible)
    return (photo_row_id(visible, 0) == row_id
            and command(4096, 'exec-out', 'content', 'read', '--uri', item) == PHOTO)


def choose_system_photo(command, destination):
    location = '/data/local/tmp/qa-offline-photo-picker.xml'
    for attempt in range(4):
        command(2048, 'shell', 'uiautomator', 'dump', location)
        data = command(UI_LIMIT, 'exec-out', 'cat', location)
        candidates = system_photo_locations(ElementTree.fromstring(data))
        if len(candidates) == 1:
            break
        if attempt < 3:
            time.sleep(.4)
    write_capture(destination / 'picker.xml', data)
    write_capture(destination / 'picker.png', command(PNG_LIMIT, 'exec-out', 'screencap', '-p'))
    if len(candidates) != 1:
        raise ValueError('The system picker did not identify exactly one synthetic photo')
    x, y = candidates.pop()
    command(512, 'shell', 'input', 'tap', str(x), str(y))


def system_photo_locations(root):
    candidates = set()
    for node in root.iter('node'):
        if not PICKER_PACKAGE.fullmatch(node.get('package', '')):
            continue
        label = node.get('content-desc', '')
        if not re.search(r'(photo taken|image taken|^사진 촬영)', label, re.I):
            continue
        bounds = re.fullmatch(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]', node.get('bounds', ''))
        if bounds:
            left, top, right, bottom = map(int, bounds.groups())
            if 0 <= left < right <= 720 and 0 <= top < bottom <= 1280:
                candidates.add(((left + right) // 2, (top + bottom) // 2))
    return candidates


def matches_fixture_photo(raw):
    with Image.open(BytesIO(raw)) as image, Image.open(BytesIO(PHOTO)) as reference:
        if image.size != reference.size:
            return False
        rgb = image.convert('RGB')
        return all(abs(actual - expected) <= 30
                   for point in ((12, 12), (32, 32), (48, 48), (64, 64), (84, 84))
                   for actual, expected in zip(rgb.getpixel(point), reference.getpixel(point)))


def dwell_report(command, destination):
    deadline = time.monotonic() + 340
    raw = b''
    while time.monotonic() < deadline:
        raw = command(4096, 'exec-out', 'run-as', RN_FIXTURE_PACKAGE, 'sh', '-c',
            'if [ -f files/qa-offline-dwell.json ]; then cat files/qa-offline-dwell.json; fi')
        try:
            report = json.loads(raw)
        except ValueError:
            time.sleep(1)
            continue
        if report.get('phase') in ('confirmed', 'error'):
            write_capture(destination / 'dwell.json', raw)
            return verify_dwell(report)
        time.sleep(1)
    write_capture(destination / 'dwell-incomplete.json', raw)
    raise ValueError('The isolated five-minute sample was not confirmed')


def verify_dwell(report):
    if report.get('phase') != 'confirmed':
        raise ValueError(f'Offline dwell failed: {report.get("error", "unknown error")}')
    samples, visit = report['observed'], report['visit']
    times = [sample['timestamp'] for sample in samples]
    if (len(samples) != 7 or [sample['visits'] for sample in samples] != [0, 0, 0, 0, 0, 0, 1]
            or any(not 0 < b - a <= 120_000 for a, b in zip(times, times[1:]))
            or (visit['regionId'], visit['source'], visit['startedAt'], visit['confirmedAt']) !=
                (REGION, 'gps', times[0], times[-1]) or times[-1] - times[0] < 300_000):
        raise ValueError('The product visit must occur once after at least five minutes in the same region')
    return report


def photo_shows(tree):
    return contains(tree, PHOTO_LABEL) and contains(tree, '5분 체류 확인') and contains(tree, '방문 내역 1건')


def open_region(command, directory, phase):
    mark(command, 'qa-open-offline-region')
    return capture_ui(command, directory, phase, lambda tree: contains(tree, PHOTO_TITLE))


def capture_visit_db(command, directory):
    for suffix in ('', '-wal'):
        name = VISIT_DB + suffix
        raw = command(1024 * 1024, 'exec-out', 'run-as', RN_FIXTURE_PACKAGE, 'sh', '-c',
            f'if [ -f files/SQLite/{name} ]; then cat files/SQLite/{name}; fi')
        if raw or not suffix:
            write_capture(directory / name, raw)
    return verify_visit_db(directory)


def verify_visit_db(directory):
    path = directory / VISIT_DB
    connection = sqlite3.connect(path.resolve().as_uri() + '?mode=ro', uri=True)
    try:
        if connection.execute('PRAGMA quick_check').fetchall() != [('ok',)] or connection.execute('PRAGMA foreign_key_check').fetchall():
            raise ValueError('Offline visit database integrity or foreign keys failed')
        [visit] = connection.execute('SELECT id,owner_id,session_id,region_id,started_at,confirmed_at,source,deleted_at FROM visits').fetchall()
        [photo] = connection.execute('SELECT id,owner_id,visit_id,uri,created_at FROM photos').fetchall()
        pending = connection.execute('SELECT id,owner_id,entity_type,entity_id,operation,payload,attempts FROM outbox ORDER BY entity_type').fetchall()
        if (visit[1] != 'guest' or visit[3] != REGION or visit[5] - visit[4] < 300_000 or visit[6:] != ('gps', None)
                or photo[1:3] != ('guest', visit[0]) or not PHOTO_PATH.fullmatch(photo[3])
                or [(row[1], row[2], row[3], row[4], row[6]) for row in pending] !=
                [('guest', 'photo', photo[0], 'upsert', 0), ('guest', 'visit', visit[0], 'upsert', 0)]):
            raise ValueError('Offline visit, linked photo or backup queue differed')
        return {'visit': visit, 'photo': photo, 'pending': pending}
    finally:
        connection.close()


def snapshot(command, directory, pid):
    if running_pid(command, RN_FIXTURE_PACKAGE) != pid:
        raise ValueError('Expected the same running fixture process before SQLite capture')
    command(256, 'shell', 'am', 'force-stop', RN_FIXTURE_PACKAGE)
    if command(128, 'shell', 'pidof', RN_FIXTURE_PACKAGE).strip():
        raise ValueError('The offline visit fixture did not stop')
    saved = capture_visit_db(command, directory)
    photo = command(1024 * 1024, 'exec-out', 'run-as', RN_FIXTURE_PACKAGE, 'cat', f'files/{saved["photo"][3]}')
    with Image.open(BytesIO(photo)) as image:
        image.verify()
    write_capture(directory / 'saved-photo.bin', photo)
    if not matches_fixture_photo(photo):
        raise ValueError('The attached image did not match the synthetic photo')
    saved['photoSha256'] = sha256(photo).hexdigest()
    return saved


def run_offline_visit_photo(key, command, directory, original, port, expected_hash, first_pid, *, require_system_picker=False):
    directory.mkdir(mode=0o700)
    initial = directory / 'before-restart'
    restored = directory / 'after-restart'
    initial.mkdir(mode=0o700)
    restored.mkdir(mode=0o700)
    require_server_closed(port)
    command(256, 'shell', 'svc', 'power', 'stayon', 'true')
    mark(command, 'qa-offline-visit-photo')
    write_fixture_photo(key)
    try:
        native_picker = stage_photo(command, directory)
    except (OSError, ValueError) as error:
        write_capture(directory / 'media-fixture-error.txt', str(error).encode()[:2048])
        native_picker = False
    if not native_picker:
        if require_system_picker:
            raise ValueError('The synthetic PNG did not pass MediaStore publication and byte verification')
        mark(command, 'qa-direct-photo-selection')

    initial_pid = capture_app_report(command, initial, reopening=True, product_tab=True, row_tiles=True)
    report = dwell_report(command, directory)
    region = open_region(command, initial, 'before-photo')
    tap(command, region, PHOTO_TITLE)
    if native_picker:
        try:
            choose_system_photo(command, initial)
        except (OSError, ValueError, ElementTree.ParseError) as error:
            write_capture(initial / 'picker-error.txt', str(error).encode()[:2048])
            if require_system_picker:
                raise ValueError('The required Android system picker selection failed') from error
            command(512, 'shell', 'input', 'keyevent', 'KEYCODE_BACK')
            mark(command, 'qa-direct-photo-selection')
            region = capture_ui(command, initial, 'photo-fallback', lambda tree: contains(tree, PHOTO_TITLE))
            tap(command, region, PHOTO_TITLE)
            native_picker = False
    capture_ui(command, initial, 'attached-photo', photo_shows)
    before = snapshot(command, initial, initial_pid)
    if before['visit'][0] != report['visit']['id']:
        raise ValueError('The attached photo was saved for a different observation')

    require_server_closed(port)
    restored_pid = capture_app_report(command, restored, reopening=True, product_tab=True, row_tiles=True)
    if len({first_pid, initial_pid, restored_pid}) != 3:
        raise ValueError('Offline visit and photo reopen requires a new process')
    map_error = None
    try:
        # The visited region overlay may tint, but both source/tile gates are still required.
        map_report = capture_product_map(command, restored, RN_FIXTURE_PACKAGE, ACTIVITY, restored_pid,
            product_tab=True, source_bounds=True, row_tiles=True, visit_storage=True)
    except ValueError as error:
        map_error = str(error)
        write_capture(restored / 'map-error.txt', map_error.encode())
    open_region(command, restored, 'reopened-region')
    capture_ui(command, restored, 'reopened-photo', photo_shows)
    network = capture_guest_network(command, restored / 'network-after-map.json')
    if not guest_is_in_airplane_mode(network):
        raise ValueError('The fixture was not still offline after the visit and photo restart')
    require_server_closed(port)
    capture_saved_files(command, restored, restored_pid, expected_hash, row_tiles=True)
    # capture_saved_files already stopped the app and preserved the final map files.
    after = capture_visit_db(command, restored)
    stored_photo = command(1024 * 1024, 'exec-out', 'run-as', RN_FIXTURE_PACKAGE, 'cat', f'files/{after["photo"][3]}')
    write_capture(restored / 'saved-photo.bin', stored_photo)
    after['photoSha256'] = sha256(stored_photo).hexdigest()
    restored_pack, _ = rn_report(read_bounded(restored / 'app.log', LOG_LIMIT), restored_pid, reopening=True, row_tiles=True)
    if (before != after or saved_pack(original, port, restored_pack, row_tiles=True) !=
            saved_pack(restored, port, restored_pack, row_tiles=True)
            or verify_saved_style(original) != verify_saved_style(restored)
            or (original / 'budget.journal').read_bytes() != (restored / 'budget.journal').read_bytes()):
        raise ValueError('The offline visit, photo bytes, backup queue or map changed after restarting')
    result = {'visitId': before['visit'][0], 'photoSha256': before['photoSha256'], 'backupPending': ['photo', 'visit'],
              'dwellMs': before['visit'][5] - before['visit'][4], 'picker': 'system' if native_picker else 'fixture',
              'mapVisualPassed': map_error is None, 'transportCallsAfterRestart': 0}
    write_capture(directory / 'visit-photo-result.json', json.dumps(result, sort_keys=True).encode())
    if map_error:
        raise ValueError(f'Offline visit and photo persisted, but map display failed: {map_error}')
    verify_captured_bounds(restored, restored_pid, row_tiles=True)
    return {**result, 'map': map_report}
