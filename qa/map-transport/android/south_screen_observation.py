"""Observe the raster seam once before the existing south-settling check."""

import json
from statistics import median
import time

from product_map_frames import map_frame
from capture_device import write_capture
from verify_device_capture import LOG_LIMIT, PNG_LIMIT, read_bounded


GRID_STEP = 4
MINIMUM_COLUMNS = 3


def capture_early_frame(command, folder, wait_seconds):
    returned = time.monotonic()
    timing = {'requestSecondsAfterSwipeReturn': time.monotonic() - returned}
    try:
        frame = command(PNG_LIMIT, 'exec-out', 'screencap', '-p', timeout=wait_seconds)
    except (OSError, ValueError) as error:
        timing['error'] = str(error)[:1024]
    else:
        timing['readEndSecondsAfterSwipeReturn'] = time.monotonic() - returned
        write_capture(folder/'early-screen.png', frame)
    write_capture(folder/'early-screen-timing.json', json.dumps(timing, sort_keys=True).encode())
    time.sleep(max(0, wait_seconds - (time.monotonic() - returned)))


def seam(data):
    size, northern, _, _ = map_frame(data, product_tab=True, zoom=8)
    _, southern, _, _ = map_frame(data, product_tab=True, zoom=9)
    bottom_of_north, top_of_south = {}, {}
    for x, y in northern:
        bottom_of_north[x] = max(bottom_of_north.get(x, y), y)
    for x, y in southern:
        top_of_south[x] = min(top_of_south.get(x, y), y)
    # An intervening unknown pixel sample may be a region overlay.
    return size, {x: top_of_south[x] for x in bottom_of_north.keys() & top_of_south.keys()
                  if top_of_south[x] - bottom_of_north[x] == GRID_STEP}


def compare_early_frame(folder, wait_seconds):
    timing = json.loads(read_bounded(folder/'early-screen-timing.json', LOG_LIMIT))
    if 'error' in timing:
        return {'status': 'capture-failed', 'timing': timing}
    start, end = (timing[key] for key in ('requestSecondsAfterSwipeReturn', 'readEndSecondsAfterSwipeReturn'))
    if not 0 <= start <= end <= wait_seconds:
        return {'status': 'outside-window', 'timing': timing}
    try:
        early_size, early = seam(read_bounded(folder/'early-screen.png', PNG_LIMIT))
        final_size, settled = seam(read_bounded(folder/'after-passive/screen.png', PNG_LIMIT))
    except (OSError, ValueError) as error:
        return {'status': 'invalid-frame', 'timing': timing, 'error': str(error)}
    shifts = [settled[x] - early[x] for x in early.keys() & settled.keys()]
    if early_size != final_size or len(shifts) < MINIMUM_COLUMNS:
        return {'status': 'insufficient-matching-columns', 'timing': timing, 'matchedColumns': len(shifts)}
    return {'status': 'measured', 'timing': timing, 'matchedColumns': len(shifts),
            'seamShiftMedianPixels': median(shifts), 'seamShiftRangePixels': [min(shifts), max(shifts)]}
