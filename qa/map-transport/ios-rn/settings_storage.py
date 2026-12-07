"""Read and verify storage evidence from an isolated settings trial."""

from contextlib import closing
import json
import sqlite3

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


def inspect_native_dwell(observation, visit):
    start, first_new, observed = (observation[key] for key in ('start', 'firstNewSampleAt', 'checkedAt'))
    visit_id, _, _, _, entered, confirmed, _ = visit
    require((observation['visitId'], observation['startedAt'], observation['confirmedAt']) ==
            (visit_id, entered, confirmed), 'the location result does not match the saved visit')
    require(start <= first_new < confirmed <= observed and 295_000 <= observed - start <= 345_000,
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
