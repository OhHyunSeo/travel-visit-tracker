import { NativeModules as DeviceNativeModules } from 'react-native';

export { Platform, TurboModuleRegistry } from 'react-native';

let fixtureGuard;
export function setSettingsDownloadGuard(guard) {
  fixtureGuard = guard;
}

export const NativeModules = new Proxy({}, {
  get(_target, name) {
    return name === 'TripPaintingAndroidOfflineDownload' ? fixtureGuard : DeviceNativeModules[name];
  },
});
