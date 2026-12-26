"""Read and verify storage evidence from an isolated settings trial."""

from contextlib import closing
from hashlib import sha256
import json
from pathlib import Path
import sqlite3
import uuid

from settings_fixture import require


def inspect_location_timing(location, region_id):
    started, first, latest = (location[key] for key in ('started', 'candidateAt', 'sampleAt'))
    require(location['regionId'] == region_id and 0 <= location['accuracyM'] <= 50,
            'the foreground collector did not observe an accurate sample in the selected region')
    require(started <= latest <= started + 20_000,
            'no new location sample was observed in the collection window')
    # Core Location can deliver a cached first fix. The app clears the prior candidate when recording starts.
    require(started - 120_000 <= first <= latest,
            'the candidate start is outside the product location age limit or after the latest sample')
    return {'accuracyM': location['accuracyM'], 'sampleAfterStartMs': latest - started,
            'cachedCandidateAgeMs': max(0, started - first)}


def inspect_native_dwell(observation, visit, *, device=False):
    start, first_new, observed = (observation[key] for key in ('start', 'firstNewSampleAt', 'checkedAt'))
    visit_id, _, _, _, entered, confirmed, _ = visit
    require((observation['visitId'], observation['startedAt'], observation['confirmedAt']) ==
            (visit_id, entered, confirmed), 'the location result does not match the saved visit')
    if device:
        require(start <= entered <= first_new, 'the device used a fix from before the current recording')
    deadline = min(entered, start + 180_000) + 345_000 if device else start + 345_000
    require(start <= first_new < confirmed <= observed and start + 295_000 <= observed <= deadline,
            'the recorded visit did not follow a fresh sample and roughly five minutes of elapsed time')
    require(300_000 <= confirmed - entered <= 330_000, 'the recorded visit did not reach the five-minute dwell threshold')
    return {'sensorDwellMs': confirmed - entered, 'elapsedMs': observed - start,
            'firstSampleAfterStartMs': first_new - start}


def unique_file(container, name):
    paths = list(container.rglob(name))
    require(len(paths) == 1 and paths[0].resolve().is_relative_to(container), f'wrong {name} location')
    return paths[0]


def sqlite_rows(database, query):
    with closing(sqlite3.connect(database.as_uri() + '?mode=ro', uri=True, timeout=1)) as db:
        require(db.execute('PRAGMA quick_check').fetchall() == [('ok',)], f'invalid {database.name}')
        return db.execute(query).fetchall()


def inspect_map(container, bundle):
    launched = json.loads((container / 'Documents/settings-launch.json').read_bytes())
    app = unique_file(container, 'trip-painting-background-maps-v1.db')
    sdk = container / 'Library/Application Support' / bundle / '.mapbox/cache.db'
    require(sdk.is_file() and sdk.resolve().is_relative_to(container), 'missing isolated SDK database')
    [(metadata, pack_id, style)] = sqlite_rows(app, 'SELECT metadata,pack_id,style_json FROM background_map_operation')
    operation = json.loads(metadata)
    budget = list((container / 'Documents/fixture-ledgers').glob('*/request-budget-v1.sqlite'))
    require(all(item.resolve().is_relative_to(container) for item in budget), 'budget escaped the isolated app')
    return {
        'pid': launched['pid'], 'packId': pack_id, 'operationId': operation['operationId'],
        'plan': json.loads(operation['plan']), 'style': style,
        'regions': sqlite_rows(sdk, 'SELECT id FROM regions'),
        'tiles': sqlite_rows(sdk, 'SELECT region_id,tile_id FROM region_tiles ORDER BY region_id,tile_id'),
        'resources': sqlite_rows(sdk, 'SELECT region_id,resource_id FROM region_resources ORDER BY region_id,resource_id'),
        'budget': [sqlite_rows(path, 'SELECT tile_attempts,reserved_bytes FROM request_budget') for path in budget],
    }


def inspect_visit(container, region_id, native_dwell, copy_attachment=None, device_photo=None):
    database = unique_file(container, 'trip-painting-v1.db')
    visits = sqlite_rows(database, 'SELECT id,owner_id,region_id,source,started_at,confirmed_at,deleted_at FROM visits')
    photos = sqlite_rows(database, 'SELECT id,owner_id,visit_id,uri FROM photos')
    outbox = sqlite_rows(database, 'SELECT id,owner_id,entity_type,entity_id,operation,attempts FROM outbox ORDER BY entity_type')
    require(len(visits) == len(photos) == 1 and not sqlite_rows(database, 'PRAGMA foreign_key_check'),
            'unexpected visit, photo or foreign key state')
    [(visit, owner, region, source, started, confirmed, deleted)] = visits
    [(photo, photo_owner, parent, uri)] = photos
    fresh_dwell = 300_000 <= confirmed - started <= 330_000 if native_dwell else confirmed - started == 300_000
    require((owner, region, source, deleted) == ('guest', region_id, 'gps', None) and fresh_dwell
            and (photo_owner, parent) == (owner, visit), 'the saved photo or visit is linked to the wrong record')
    require([entry[1:] for entry in outbox] == [
        (owner, 'photo', photo, 'upsert', 0), (owner, 'visit', visit, 'upsert', 0)],
        'the two local backup entries did not stay queued')
    relative = Path(uri)
    extensions = ('png', 'jpg', 'jpeg', 'heic', 'webp') if device_photo is not None else ('png', 'jpg', 'jpeg')
    require(str(relative) == uri and relative.parts in [('visit-photos', f'{photo}.{extension}') for extension in extensions]
            and str(uuid.UUID(photo)) == photo.lower(), 'unexpected photo URI')
    if device_photo is not None:
        size, digest = device_photo['bytes'], device_photo['sha256']
        require(device_photo['photoId'] == photo and type(size) is int and size > 0 and
                isinstance(digest, str) and len(digest) == 64 and all(c in '0123456789abcdef' for c in digest),
                'the on-device photo digest does not match the attachment')
        return {'visits': visits, 'photos': photos, 'outbox': outbox, 'photoBytes': size, 'photoSHA256': digest}

    from PIL import Image

    root = container / 'Documents' / 'visit-photos'
    if copy_attachment is not None:
        copy_attachment(Path('Documents') / relative)
    file = container / 'Documents' / relative
    require(file.is_file() and file.resolve() == file and root.resolve().is_relative_to(container),
            'the attached file is outside the isolated app')
    content = file.read_bytes()
    require(0 < len(content) < 64 * 1024, 'unexpected synthetic photo size')
    with Image.open(file) as picture:
        require(picture.size == (32, 24), 'wrong synthetic photo dimensions')
        color = picture.convert('RGB').getpixel((16, 12))
        require(all(abs(actual - expected) <= 4 for actual, expected in zip(color, (24, 188, 91))),
                'the attachment is not the selected synthetic photo')
    return {'visits': visits, 'photos': photos, 'outbox': outbox, 'photoBytes': len(content),
            'photoSHA256': sha256(content).hexdigest()}
