import React, { useEffect, useState } from 'react';
import { useRouter } from 'expo-router';
import { AppState, Image, Text } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { CryptoDigestAlgorithm, digest, randomUUID } from 'expo-crypto';
import { File, Paths } from 'expo-file-system';
import { expo } from '../app.json';
import { findRegion } from '../product-source/data/regions';
import { advanceDwell, dwellPolicy } from '../product-source/domain/dwell';
import { boundaryDistance } from '../product-source/domain/geometry';
import { attachPhoto, resolvePhotoUri } from '../product-source/services/photos.native';
import { startTracking, stopTracking } from '../product-source/services/tracking';
import { getRepository } from '../product-source/storage/database';
import { Button } from '../product-source/ui/Button';

const { regionId, route } = expo.extra.settingsRegion;
const deviceTrial = expo.extra.settingsLocationTrial === 'iphoneos';

function writeLocationEvidence(name, evidence) {
  const file = new File(Paths.document, name);
  file.create({ overwrite: true });
  file.write(JSON.stringify(evidence));
}

async function observeSimulatorLocation(repository) {
  const started = Date.now();
  let evidence;
  await startTracking(false);
  try {
    while (!evidence && Date.now() - started < 20_000) {
      const { candidate, diagnostics, visits } = await repository.snapshot(false);
      if (candidate?.regionId === regionId && candidate.confirmedAt === null &&
          diagnostics.collectorMode === 'foreground' && diagnostics.lastSampleAt >= started &&
          Number.isFinite(diagnostics.accuracyM) && diagnostics.accuracyM <= 50 && visits.length === 1) {
        evidence = { regionId, started, sampleAt: diagnostics.lastSampleAt,
          candidateAt: candidate.startedAt, accuracyM: diagnostics.accuracyM };
      } else {
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
  } finally {
    await stopTracking();
  }
  if (!evidence) throw new Error('시험 위치가 수집기에 도착하지 않았습니다.');
  const after = await repository.snapshot(false);
  if (after.recording || after.candidate || after.diagnostics.collectorMode !== 'off') {
    throw new Error('시험 위치 수집기가 중지되지 않았습니다.');
  }
  writeLocationEvidence('settings-location-observation.json', evidence);
}

async function recordNativeVisit(repository, onCandidate) {
  const start = Date.now();
  const windowMs = dwellPolicy.dwellMs + 45_000;
  // Allow a slow outdoor fix or one restart after a location gap on the device.
  const latestStart = start + (deviceTrial ? 180_000 : 0);
  let deadline = start + windowMs;
  let candidateStart;
  let firstNewSampleAt;
  let evidence;
  await startTracking(false);
  let interrupted = false;
  const listener = AppState.addEventListener('change', state => {
    if (state === 'background') interrupted = true;
  });
  try {
    while (!evidence && Date.now() < deadline) {
      if (interrupted) throw new Error('화면을 벗어나 체류 시험이 중단됐습니다.');
      const { candidate, diagnostics, visits } = await repository.snapshot(false);
      if (visits.length !== 0) {
        const [visit] = visits;
        if (visits.length !== 1 || firstNewSampleAt === undefined || visit.regionId !== regionId ||
            visit.startedAt !== candidateStart || visit.startedAt < start ||
            visit.confirmedAt - visit.startedAt < dwellPolicy.dwellMs) {
          throw new Error('위치 수집에서 방문이 예상과 다르게 저장됐습니다.');
        }
        evidence = { start, firstNewSampleAt, checkedAt: Date.now(),
          visitId: visit.id, startedAt: visit.startedAt, confirmedAt: visit.confirmedAt };
      } else {
        if (candidate?.regionId === regionId && candidate.confirmedAt === null &&
            diagnostics.collectorMode === 'foreground' && diagnostics.lastSampleAt >= start) {
          if (candidate.startedAt !== candidateStart) {
            candidateStart = candidate.startedAt;
            firstNewSampleAt = diagnostics.lastSampleAt;
            deadline = Math.min(candidateStart, latestStart) + windowMs;
          }
          onCandidate(Math.floor((candidate.lastObservedAt - candidate.startedAt) / 1000));
        } else {
          onCandidate(null);
        }
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
  } finally {
    listener.remove();
    await stopTracking();
  }
  const after = await repository.snapshot(false);
  if (!evidence || after.recording || after.candidate || after.diagnostics.collectorMode !== 'off') {
    throw new Error('실제 시간의 방문 기록 또는 수집 중지를 확인하지 못했습니다.');
  }
  writeLocationEvidence('settings-native-dwell.json', evidence);
}

async function recordPhotoProof(photo) {
  const launch = JSON.parse(await new File(Paths.document, 'settings-launch.json').text());
  const bytes = await new File(resolvePhotoUri(photo.uri)).bytes();
  const hash = await digest(CryptoDigestAlgorithm.SHA256, bytes);
  const sha256 = Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, '0')).join('');
  writeLocationEvidence('settings-photo-proof.json', {
    pid: launch.pid, photoId: photo.id, bytes: bytes.length, sha256,
  });
}

async function replayVisit(repository) {
  const startedAt = Date.now() - 360_000;
  const [inside] = route;
  const outside = [130, 38];
  if (findRegion(...inside)?.id !== regionId || findRegion(...outside)) {
    throw new Error('시험 좌표와 경계가 일치하지 않습니다.');
  }
  await repository.setRecording(true);
  try {
    async function sample([longitude, latitude], timestamp) {
      const region = findRegion(longitude, latitude);
      const observation = {
        longitude, latitude, accuracy: 5, timestamp,
        regionId: region?.id ?? null,
        boundaryDistanceM: region ? boundaryDistance([longitude, latitude], region.feature.geometry) : Infinity,
      };
      await repository.processObservation(
        previous => advanceDwell(previous, observation, timestamp, randomUUID),
        randomUUID, { timestamp, accuracy: observation.accuracy, receivedAt: timestamp },
      );
    }

    await sample(outside, startedAt - 60_000);
    for (let index = 0; index < 5; index += 1) await sample(inside, startedAt + index * 60_000);
    if ((await repository.snapshot(false)).visits.length !== 0) {
      throw new Error('5분을 채우기 전에 방문이 저장됐습니다.');
    }
    const confirmedAt = startedAt + 300_000;
    await sample(inside, confirmedAt);
    await sample(inside, confirmedAt);
    const { visits } = await repository.snapshot(false);
    if (visits.length !== 1 || visits[0].regionId !== regionId || visits[0].confirmedAt !== confirmedAt) {
      throw new Error('시험 방문이 기준과 일치하지 않습니다.');
    }
  } finally {
    await repository.setRecording(false);
  }
}

export default function OfflineVisitTrial() {
  const router = useRouter();
  const [snapshot, setSnapshot] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [locationObserved, setLocationObserved] = useState(false);
  const [dwellSeconds, setDwellSeconds] = useState(null);
  const [recording, setRecording] = useState(false);

  useEffect(() => {
    let active = true;
    getRepository().then(repository => repository.snapshot(false)).then(
      next => { if (active) setSnapshot(next); },
      problem => { if (active) setError(problem.message); },
    );
    return () => { active = false; };
  }, []);

  async function perform(action) {
    setBusy(true);
    setError('');
    try {
      const repository = await getRepository();
      await action(repository);
      setSnapshot(await repository.snapshot(false));
    } catch (problem) {
      setError(problem.message);
    } finally {
      setBusy(false);
    }
  }

  const visit = snapshot?.visits[0];
  const photo = snapshot?.photos.find(entry => entry.visitId === visit?.id);
  async function record(repository) {
    setRecording(true);
    setDwellSeconds(null);
    try {
      await recordNativeVisit(repository, setDwellSeconds);
    } finally {
      setRecording(false);
    }
  }

  async function photoLoaded() {
    try {
      if (deviceTrial) await recordPhotoProof(photo);
      setLoaded(true);
    } catch {
      setError('시험 사진의 파일 확인에 실패했습니다.');
    }
  }

  return (
    <SafeAreaView style={{ flex: 1, padding: 16, gap: 12 }}>
      <Text>오프라인 방문 기록</Text>
      {error ? <Text testID="offline-visit-error">{error}</Text> : null}
      {expo.extra?.settingsLocationTrial && snapshot && !visit &&
        <Button title={deviceTrial ? '현재 위치로 5분 방문 기록' : '실제 시간으로 방문 기록'}
          disabled={busy} onPress={() => void perform(record)} />}
      {snapshot && !visit && !recording && <Button title="합성 위치로 방문 기록" disabled={busy}
        onPress={() => void perform(replayVisit)} />}
      {recording && dwellSeconds === null && <Text>선택 지역의 정확한 위치를 기다리는 중</Text>}
      {recording && dwellSeconds !== null && <Text>선택 지역 체류 후보 확인됨</Text>}
      {recording && deviceTrial && dwellSeconds !== null && <Text>체류 {dwellSeconds}초 / 300초</Text>}
      {visit && <Text>시험 방문 한 건 저장됨</Text>}
      {visit && !photo && <Button title="시험 사진 첨부" disabled={busy}
        onPress={() => void perform(() => attachPhoto(visit.id))} />}
      {photo && <Image source={{ uri: resolvePhotoUri(photo.uri) }} style={{ width: 96, height: 96 }}
        onLoad={() => void photoLoaded()} />}
      {loaded && <Text>저장된 시험 사진 표시됨</Text>}
      {expo.extra?.settingsLocationTrial === 'iphonesimulator' && photo && <Button title="시뮬레이터 위치 받기" disabled={busy || locationObserved}
        onPress={() => void perform(async repository => {
          await observeSimulatorLocation(repository);
          setLocationObserved(true);
        })} />}
      {locationObserved && <Text>제품 위치 수집 확인됨</Text>}
      <Button secondary title="지도 설정으로 돌아가기" disabled={busy} onPress={() => router.back()} />
    </SafeAreaView>
  );
}
