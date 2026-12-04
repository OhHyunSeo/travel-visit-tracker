import React, { useEffect } from 'react';
import { AppRegistry, NativeModules, Text, TurboModuleRegistry } from 'react-native';
import { File, Paths } from 'expo-file-system';
import { getBackgroundMapOperationRepository } from './src/storage/database';
import { recoverInstalledBackgroundMapOperation } from './src/services/backgroundMapRecovery.native';
import seed from './pause-seed.json';

const native = TurboModuleRegistry.getEnforcing('MLRNOfflineModule');
const report = (phase, fields = {}) =>
  NativeModules.TPRecoveryReport.publish(JSON.stringify({ phase, ...fields }));

async function waitFor(read, timeout, label) {
  const end = performance.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 30));
  } while (performance.now() < end);
  throw new Error(`Wait expired: ${label}`);
}

async function statusFields(store, id, state, tiles) {
  const status = await native.getPackStatus(id);
  if (status?.id !== id || status.state !== state || status.completedTileCount !== tiles)
    return null;
  const listed = await native.getPacks();
  if ((await store.current())?.packId !== id || listed.length !== 1 || listed[0].id !== id)
    throw new Error('The SDK and app no longer have the same single bound pack');
  return { packId: id, state, tiles, resources: status.completedResourceCount,
    required: status.requiredResourceCount };
}

async function run({ origin, reopening, productMap }) {
  if (!/^https:\/\/127\.0\.0\.1:\d{4,5}$/.test(origin)) throw new Error('Expected the isolated HTTPS fixture');
  const store = await getBackgroundMapOperationRepository();
  if (reopening) {
    if (!productMap || NativeModules.TripPaintingOfflineMaps.isCacheOnly() !== true)
      throw new Error('Restart must run with native connectivity disabled');
    const active = await recoverInstalledBackgroundMapOperation();
    if (active.kind !== 'complete') throw new Error('Restart lost the completed pack');
    const status = await statusFields(store, active.packId, 'complete', 2);
    if (!status) throw new Error('Restart did not list the original completed region');
    report('reopened', status);
    return;
  }

  const start = new File(Paths.document, 'qa-start-held-tile');
  const pause = new File(Paths.document, 'qa-pause-held-tile');
  const resume = new File(Paths.document, 'qa-resume-held-tile');
  const { styleJson, metadata } = seed;
  const { bounds, minZoom, maxZoom } = JSON.parse(metadata.plan);
  if (start.exists || pause.exists || resume.exists || !await store.prepare(metadata, styleJson))
    throw new Error('Expected fresh fixture storage');
  if (JSON.parse(styleJson).sources.fixture.tiles[0] !== `${origin}/resource/tile/{z}_{x}_{y}`)
    throw new Error('Stored style does not point only to the expected fixture');

  report('ready');
  await waitFor(() => start.exists, 30000, 'explicit host start');
  const { id } = await native.createPack({ mapStyle: `${origin}/resource/style/sdk`,
    bounds, minZoom, maxZoom, metadata: JSON.stringify(metadata) });
  if (!await store.bindPack(metadata, id)) throw new Error('Could not bind the new synthetic pack');
  const before = await waitFor(() => pause.exists && statusFields(store, id, 'active', 1), 4700,
    'held southern request and one completed tile');
  report('before-pause', before);
  await native.pausePackDownload(id);
  report('paused', await waitFor(() => statusFields(store, id, 'inactive', 1), 2500, 'inactive partial pack'));

  await waitFor(() => resume.exists, 30000, 'explicit host resume');
  await native.resumePackDownload(id);
  report('resumed', await waitFor(() => statusFields(store, id, 'complete', 2), 7000, 'same completed pack'));
}

function PauseResumeEntry(props) {
  useEffect(() => {
    void run(props).catch((error) => report('error', { error: String(error) }));
  }, [props.origin, props.reopening, props.productMap]);
  return <Text>합성 지도 팩 다운로드 중지·재개 시험</Text>;
}

AppRegistry.registerComponent('TripMapRecoveryQA', () => PauseResumeEntry);
