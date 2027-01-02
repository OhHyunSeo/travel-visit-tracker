import { AndroidConfig, IOSConfig } from 'expo/config-plugins';
import { expect, it } from 'vitest';
import config from '../app.config';

// A responsive layout alone cannot override a native portrait lock.
it('lets Android follow the device orientation when displaying a photo or map', () => {
  const manifest = AndroidConfig.Orientation.setAndroidOrientation(config, {
    manifest: {
      $: { 'xmlns:android': 'http://schemas.android.com/apk/res/android' },
      queries: [],
      application: [
        {
          $: { 'android:name': '.MainApplication' },
          activity: [
            { $: { 'android:name': '.MainActivity', 'android:screenOrientation': 'portrait' } },
          ],
        },
      ],
    },
  });
  const main = AndroidConfig.Manifest.getMainActivityOrThrow(manifest);
  expect(main.$['android:screenOrientation']).toBe('unspecified');
});

it('allows portrait and both landscape directions in the iPhone build', () => {
  const plist = IOSConfig.Orientation.setOrientation(config, {});
  expect(plist.UISupportedInterfaceOrientations).toEqual(
    expect.arrayContaining([
      'UIInterfaceOrientationPortrait',
      'UIInterfaceOrientationLandscapeLeft',
      'UIInterfaceOrientationLandscapeRight',
    ]),
  );
});
