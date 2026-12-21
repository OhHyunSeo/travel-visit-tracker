import React from 'react';
import { AppRegistry } from 'react-native';
import { ExpoRoot } from 'expo-router';
import { PauseResumeSettingsContext } from './pause-resume-settings-context';

const routes = require.context('./app');

function PauseResumeSettingsEntry(props) {
  return (
    <PauseResumeSettingsContext.Provider value={props}>
      <ExpoRoot context={routes} location="/" />
    </PauseResumeSettingsContext.Provider>
  );
}

AppRegistry.registerComponent('TripMapRecoveryQA', () => PauseResumeSettingsEntry);
