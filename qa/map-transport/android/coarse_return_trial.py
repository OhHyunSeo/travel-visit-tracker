"""Measure one fixed coarse return input without enabling the return controller."""

import json
import time

from product_map_frames import map_frame
from capture_device import require_foreground, running_pid, write_capture
from row_pan_observations import verify_settling
from row_pan_trial import COAST_DIMENSIONS, capture_settled, midpoint_correction_plan
from row_return_trial import OBSERVED_RETURN_RANGE, RETURN_POLICY, camera_error
from small_pan_trial import displacement, snapshot
from verify_device_capture import LOG_LIMIT, PNG_LIMIT, read_bounded


OBSERVATION = {
    'gesture': [360, 614, 360, 803, 500],
    'waitAfterInputSeconds': .75,
    'historicalErrorYPixels': -176.63964670849964,
    'maximumEntryDifferencePixels': 4,
    'maximumObserverDriftPixels': .25,
    'requiredSnapshotPhases': [['before-passive', 'saved'], ['after-passive', 'saved'], ['after-zoom9', 'zoom9']],
}


def coarse_return_plan():
    return {**midpoint_correction_plan(), 'id': 'coastal-coarse-return-189-observer-v1',
            'coarseObservation': OBSERVATION}


SOUTH_PREPARATION = {'gesture': [360, 652, 360, 460, 500],
                     'waitAfterInputSeconds': .75,
                     'maximumControlDriftPixels': OBSERVATION['maximumObserverDriftPixels']}


def south_preparation_plan():
    return {**midpoint_correction_plan(), 'id': 'coastal-south-passive-first-v1',
            'southPreparationObservation': SOUTH_PREPARATION}


def south_prepared_coarse_plan():
    return {**south_preparation_plan(), 'id': 'coastal-south-passive-first-return-189-v1',
            'coarseObservation': OBSERVATION,
            'fixedReturnAcceptance': {key: RETURN_POLICY[key]
                                      for key in ('cameraTolerancePixels', 'sampleOverlapPercent')}}


def coarse_return_observation_plan(mode):
    if mode == 'south-preparation':
        return south_preparation_plan()
    if mode == 'south-prepared-coarse':
        return south_prepared_coarse_plan()
    if mode == 'south-early-coarse':
        from south_screen_observation import GRID_STEP, MINIMUM_COLUMNS
        return {**south_prepared_coarse_plan(), 'id': 'coastal-south-early-screen-return-189-v1',
                'earlySouthScreen': {'maximumReadEndSeconds': SOUTH_PREPARATION['waitAfterInputSeconds'],
                                     'gridStepPixels': GRID_STEP, 'minimumMatchedColumns': MINIMUM_COLUMNS}}
    return coarse_return_plan()


def require_south_control(start, before):
    drift = displacement(start, before)
    if max(map(abs, drift)) > SOUTH_PREPARATION['maximumControlDriftPixels']:
        raise ValueError('South preparation moved before the fixed input')
    return drift


def verify_south_preparation(directory, start, pid, *, allow_coarse=False, observe_early=False):
    root = directory / 'south-preparation-observation'
    if (directory/'pan-return').exists() or (not allow_coarse and (directory/'coarse-return-observation').exists()):
        raise ValueError('South preparation must be separate from return input')
    if json.loads(read_bounded(root/'gesture.json', LOG_LIMIT)) != SOUTH_PREPARATION['gesture']:
        raise ValueError('South preparation gesture differs from the fixed input')
    before = root/'before-passive'
    after = root/'after-passive'
    for phase in (before, after):
        require_tile_samples(verify_settling(phase, start, pid, 'saved'))
    reasserted = directory/'pan-south'
    require_tile_samples(verify_settling(reasserted, start, pid, 'zoom9'))
    baseline, passive, zoom = snapshot(before, 'saved'), snapshot(after, 'saved'), snapshot(reasserted, 'zoom9')
    report = {'observationsOnly': True, 'controlDriftPixels': require_south_control(start, baseline),
              'passiveScreenDelta': displacement(baseline, passive), 'reassertScreenDelta': displacement(passive, zoom),
              'entryDifferenceYPixels': abs(camera_error(zoom['center'], start['center'])[1] - OBSERVATION['historicalErrorYPixels'])}
    if observe_early:
        from south_screen_observation import compare_early_frame
        report['earlyScreenObservation'] = compare_early_frame(root, SOUTH_PREPARATION['waitAfterInputSeconds'])
    return report


def require_entry(before, south, start):
    error = camera_error(before['center'], start['center'])
    if (abs(error[0]) > RETURN_POLICY['cameraTolerancePixels'] or
            abs(error[1] - OBSERVATION['historicalErrorYPixels']) > OBSERVATION['maximumEntryDifferencePixels']):
        raise ValueError(f'Coarse observation is outside its entry neighborhood (X/Y error {error})')
    if max(map(abs, displacement(south, before))) > OBSERVATION['maximumObserverDriftPixels']:
        raise ValueError('Coarse observation moved before the fixed gesture')
    return error


def follow_up_candidate(entry, movement, observer_drift, overlaps):
    noise = OBSERVATION['maximumObserverDriftPixels']
    tolerance = RETURN_POLICY['cameraTolerancePixels']
    if movement[1] <= 0 or max(map(abs, observer_drift)) > noise or abs(entry[0] + movement[0]) + noise > tolerance:
        return None
    actual_y = entry[1] + movement[1]
    historical_y = OBSERVATION['historicalErrorYPixels'] + movement[1]
    if max(abs(actual_y), abs(historical_y)) + noise <= tolerance and all(
            tile['overlap'] * 100 >= max(tile['start'], tile['observed']) * RETURN_POLICY['sampleOverlapPercent']
            for tile in overlaps.values()):
        return 'direct'
    low, high = OBSERVED_RETURN_RANGE['fineErrorYPixels']
    if low + noise <= min(actual_y, historical_y) and max(actual_y, historical_y) <= high - noise:
        return 'existing-fine-stage'
    return None


def require_tile_samples(metrics):
    if (metrics['dimensions'] != list(COAST_DIMENSIONS) or
            min(metrics['topTileSamples'], metrics['bottomTileSamples']) < 40):
        raise ValueError('Coarse observation lost its dimensions or either cached tile')


def tile_overlap(start_frame, after_frame):
    overlaps = {}
    for zoom, label in ((8, 'top'), (9, 'bottom')):
        initial_samples = map_frame(start_frame, product_tab=True, zoom=zoom)[1]
        observed_samples = map_frame(after_frame, product_tab=True, zoom=zoom)[1]
        overlaps[label] = {'start': len(initial_samples), 'observed': len(observed_samples),
                           'overlap': len(initial_samples & observed_samples)}
    return overlaps


def fixed_return_check(error, overlaps):
    tile_passed = {name: tile['overlap'] * 100 >= max(tile['start'], tile['observed']) * RETURN_POLICY['sampleOverlapPercent']
                   for name, tile in overlaps.items()}
    camera_passed = max(map(abs, error)) <= RETURN_POLICY['cameraTolerancePixels']
    return {'passed': camera_passed and all(tile_passed.values()), 'cameraPassed': camera_passed,
            'tilesPassed': tile_passed, 'cameraErrorPixels': error, 'tileSamples': overlaps}


def verify_coarse_return(directory, start, pid, *, assess_final=False):
    root = directory / 'coarse-return-observation'
    if (directory / 'pan-return').exists():
        raise ValueError('Coarse observation must be separate from the return trial')
    if json.loads(read_bounded(root / 'gesture.json', LOG_LIMIT)) != OBSERVATION['gesture']:
        raise ValueError('Coarse observation gesture differs from the fixed input')
    records = {}
    for label, phase in OBSERVATION['requiredSnapshotPhases']:
        require_tile_samples(verify_settling(root / label, start, pid, phase))
        records[label] = snapshot(root / label, phase)
    before, after, reasserted = (records[label] for label, _ in OBSERVATION['requiredSnapshotPhases'])
    entry = require_entry(before, snapshot(directory / 'pan-south', 'zoom9'), start)
    movement = displacement(before, after)
    drift = displacement(after, reasserted)
    start_frame = read_bounded(directory / 'pan-start/screen.png', PNG_LIMIT)
    after_frame = read_bounded(root / 'after-passive/screen.png', PNG_LIMIT)
    overlaps = tile_overlap(start_frame, after_frame)
    report = {'observationsOnly': True, 'entryErrorPixels': entry, 'passiveScreenDelta': movement,
              'reassertScreenDelta': drift, 'residualErrorPixels': camera_error(after['center'], start['center']),
              'projectedHistoricalResidualYPixels': OBSERVATION['historicalErrorYPixels'] + movement[1],
              'tileSamples': overlaps, 'followUpCandidate': follow_up_candidate(entry, movement, drift, overlaps)}
    if assess_final:
        final_frame = read_bounded(root / 'after-zoom9/screen.png', PNG_LIMIT)
        report['fixedReturnCheck'] = fixed_return_check(camera_error(reasserted['center'], start['center']),
                                                       tile_overlap(start_frame, final_frame))
    return report


def capture_coarse_return(command, directory, package, activity, pid, start, *, assess_final=False):
    root = directory / 'coarse-return-observation'
    root.mkdir(mode=0o700)
    for label, phase in OBSERVATION['requiredSnapshotPhases']:
        target = root / label
        target.mkdir(mode=0o700)
        require_tile_samples(capture_settled(command, target, package, activity, pid, start, phase=phase))
        if label == 'before-passive':
            require_entry(snapshot(target, phase), snapshot(directory / 'pan-south', 'zoom9'), start)
            require_foreground(command, activity)
            if running_pid(command, package) != pid:
                raise ValueError('Product process changed before the coarse observation')
            gesture = OBSERVATION['gesture']
            write_capture(root / 'gesture.json', json.dumps(gesture).encode())
            command(512, 'shell', 'input', 'swipe', *map(str, gesture))
            time.sleep(OBSERVATION['waitAfterInputSeconds'])
    report = verify_coarse_return(directory, start, pid, assess_final=assess_final)
    write_capture(root / 'response.json', json.dumps(report, sort_keys=True).encode())
