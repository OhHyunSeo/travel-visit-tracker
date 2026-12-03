import React from 'react';
import { AppRegistry, NativeModules, Text } from 'react-native';
import { ExpoRoot } from 'expo-router';

const routes = require.context('./app');

function CandidateRemovalEntry({ reopening, productMap }) {
  if (!reopening || !productMap || NativeModules.TripPaintingOfflineMaps.isCacheOnly() !== true)
    return <Text>시험 앱의 캐시 전용 모드 확인 실패</Text>;
  return <ExpoRoot context={routes} location="/" />;
}

AppRegistry.registerComponent('TripMapRecoveryQA', () => CandidateRemovalEntry);
