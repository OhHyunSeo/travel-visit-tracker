import { NativeModules, Platform } from 'react-native';
import { CryptoDigestAlgorithm, digestStringAsync } from 'expo-crypto';
import { getBackgroundMapOperationRepository } from '../storage/database';
import { loadSavedBackgroundMap } from './backgroundMapDisplay';
import { recoverInstalledBackgroundMapOperation } from './backgroundMapRecovery.native';

export function getSavedBackgroundMap() {
  const native = NativeModules.TripPaintingOfflineMaps;
  return loadSavedBackgroundMap({
    canReadSavedMap: () =>
      typeof native?.completedMapReadsAreProtected === 'function'
        ? native.completedMapReadsAreProtected() === true
        : native?.isCacheOnly?.() === true,
    recover: recoverInstalledBackgroundMapOperation,
    styleForPack: async (packId) =>
      (await getBackgroundMapOperationRepository()).styleForPack(packId),
    digestStyle: (style) => digestStringAsync(CryptoDigestAlgorithm.SHA256, style),
    resolveCompletedStyle:
      Platform.OS === 'ios'
        ? async (id, style, metadata) =>
            typeof native?.resolveCompletedPackStyle === 'function'
              ? native.resolveCompletedPackStyle(id, style, metadata)
              : null
        : undefined,
  });
}
