import React, { useEffect, useState } from 'react';
import { NativeModules, Pressable, ScrollView, Text } from 'react-native';
import { TurboModuleRegistry } from 'react-native';
import { getBackgroundMapOperationRepository, getRepository } from '../src/storage/database';
import { BackgroundMapStatus } from '../src/ui/BackgroundMapStatus.native';
import seed from '../candidate-seed.json';

const visitId = 'a8a4ced7-63fe-4a54-a94a-7475e5f1c984';
const native = TurboModuleRegistry.getEnforcing('MLRNOfflineModule');

function publish(report) {
  NativeModules.TPRecoveryReport.publish(JSON.stringify(report));
}

async function initialize() {
  const store = await getBackgroundMapOperationRepository();
  if (await store.current()) return;
  const listed = await native.getPacks();
  if (listed.length !== 2 || ![seed.active, seed.candidate].every(({ packId }) =>
    listed.some(({ id }) => id === packId))) throw new Error('Expected both synthetic SDK packs');

  const { active, candidate } = seed;
  if (!await store.prepare(active.metadata, active.styleJson) ||
      !await store.bindPack(active.metadata, active.packId) ||
      !await store.stageReplacement(active, candidate.metadata, candidate.styleJson) ||
      !await store.bindReplacementPack(active, candidate, candidate.packId))
    throw new Error('Could not save the synthetic bindings');
  const visits = await getRepository();
  const plan = JSON.parse(active.metadata.plan);
  await visits.developmentVisit(plan.regionId, visitId, 1796270400000);
}

async function report(phase) {
  const store = await getBackgroundMapOperationRepository();
  const visits = await getRepository();
  const packs = await native.getPacks();
  const statuses = await Promise.all(packs.map(async ({ id }) => {
    const state = await native.getPackStatus(id);
    return { id, state: state?.state, resources: state?.completedResourceCount,
      required: state?.requiredResourceCount, tiles: state?.completedTileCount };
  }));
  const snapshot = await visits.snapshot(true);
  publish({ phase, pass: true, active: (await store.current())?.packId,
    candidate: (await store.replacement())?.packId ?? null,
    statuses, visits: snapshot.visits.map(({ id }) => id) });
}

export default function CandidateRemovalRoute() {
  const [ready, setReady] = useState(false);
  const showError = (error) => publish({ phase: 'error', pass: false, error: String(error) });
  useEffect(() => {
    void initialize().then(() => report('startup')).then(() => setReady(true)).catch(showError);
  }, []);
  if (!ready) return <Text>합성 지도 팩 확인 중</Text>;
  return (
    <ScrollView contentContainerStyle={{ padding: 16, paddingTop: 48 }}>
      <BackgroundMapStatus />
      <Pressable accessibilityRole="button" onPress={() => report('after-delete').catch(showError)}>
        <Text>시험 저장 상태 읽기</Text>
      </Pressable>
    </ScrollView>
  );
}
