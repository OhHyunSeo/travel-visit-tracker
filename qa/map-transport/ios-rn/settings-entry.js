import React from 'react';
import { ExpoRoot } from 'expo-router';
import { AppRegistry } from 'react-native';
import { expo } from './app.json';

const context = require.context('./settings-routes');
const location = new URL(`${expo.scheme}:///`);
AppRegistry.registerComponent('TPRNMapQA', () => function SettingsTrial() {
  return <ExpoRoot context={context} location={location} />;
});
