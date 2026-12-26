import React, { useEffect, useState } from 'react';
import { Text } from 'react-native';
import MapScreen from '../product-routes/app/(tabs)/index';
import { useAppStore } from '../product-source/store/useAppStore';

export default function ProductMapTrial() {
  const [ready, setReady] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    // Read the isolated store without starting collectors or account synchronization.
    useAppStore.getState().refresh().then(
      () => { if (active) setReady(true); },
      () => { if (active) setError(true); },
    );
    return () => { active = false; };
  }, []);
  if (ready) return <MapScreen />;
  return <Text>{error ? '시험 기록을 읽지 못했습니다.' : '시험 기록 읽는 중'}</Text>;
}
