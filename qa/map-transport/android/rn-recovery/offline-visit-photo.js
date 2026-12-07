import { useEffect } from 'react';
import { File, Paths } from 'expo-file-system';
import { findRegion } from './src/data/regions';
import { dwellPolicy } from './src/domain/dwell';
import { boundaryDistance } from './src/domain/geometry';
import { saveObservations } from './src/services/observations';
import { getRepository } from './src/storage/database';
import { useAppStore } from './src/store/useAppStore';

const regionId = 'gb:91817680B50485812736392';
const sample = { longitude: 128.4, latitude: 38.4, accuracy: 10 };
const poll = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function offlineVisitPhotoMode() {
  return new File(Paths.document, 'qa-offline-visit-photo').exists;
}

export async function recoverOfflineVisitPhoto() {
  const stored = new File(Paths.document, 'qa-offline-dwell.json');
  const write = (report) => {
    if (!stored.exists) stored.create();
    stored.write(JSON.stringify(report));
  };
  try {
    const region = findRegion(sample.longitude, sample.latitude);
    if (region?.id !== regionId ||
        boundaryDistance([sample.longitude, sample.latitude], region.feature.geometry) <= sample.accuracy)
      throw new Error('The synthetic observation does not resolve to the saved region');
    const repository = await getRepository();
    if (repository.ownerId !== 'guest') throw new Error('Expected an isolated guest trial');
    const before = await repository.snapshot();
    if (before.visits.length === 1 && before.photos.length === 1 && stored.exists) {
      await useAppStore.getState().refresh();
      return;
    }
    if (before.visits.length || before.photos.length || stored.exists)
      throw new Error('Expected either a fresh visit fixture or its completed restart');
    await repository.setRecording(true);
    const observed = [];
    let visit;
    try {
      const start = Date.now();
      for (const offset of [0, 60_000, 120_000, 180_000, 240_000, 297_000, 300_000]) {
        while (Date.now() - start < offset) await poll(start + offset - Date.now());
        const timestamp = Date.now();
        await saveObservations([{ ...sample, timestamp }]);
        const snapshot = await repository.snapshot();
        observed.push({ timestamp, visits: snapshot.visits.length });
        write({ phase: 'recording', regionId, observed });
        if (snapshot.visits.length) {
          if (snapshot.visits.length !== 1 || offset !== 300_000) throw new Error('Visit confirmed too early or twice');
          [visit] = snapshot.visits;
        }
      }
      if (!visit || visit.source !== 'gps' || visit.regionId !== regionId ||
          visit.confirmedAt - visit.startedAt < dwellPolicy.dwellMs)
        throw new Error('The five-minute product visit did not qualify');
    } finally {
      await repository.setRecording(false);
    }
    await useAppStore.getState().refresh();
    write({ phase: 'confirmed', regionId, observed, visit });
  } catch (error) {
    if (stored.exists) {
      let previous;
      try { previous = JSON.parse(stored.textSync()); } catch { previous = {}; }
      write({ ...previous, phase: 'error', error: String(error) });
    } else {
      write({ phase: 'error', error: String(error) });
    }
    throw error;
  }
}

export function useOfflineVisitPhotoNavigation(router, pathname) {
  useEffect(() => {
    if (pathname !== '/' || !offlineVisitPhotoMode()) return;
    const request = new File(Paths.document, 'qa-open-offline-region');
    const timer = setInterval(() => {
      if (!request.exists) return;
      request.delete();
      clearInterval(timer);
      router.push({ pathname: '/region/[id]', params: { id: regionId } });
    }, 200);
    return () => clearInterval(timer);
  }, [router, pathname]);
}
