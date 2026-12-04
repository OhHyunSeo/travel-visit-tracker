import React from 'react';
import { ExpoRoot } from 'expo-router';
import { AppRegistry } from 'react-native';

const context = require.context('./settings-routes');
const location = new URL('app.trippainting.rnmapsettingsqa:///');
AppRegistry.registerComponent('TPRNMapQA', () => function SettingsTrial() {
  return <ExpoRoot context={context} location={location} />;
});
