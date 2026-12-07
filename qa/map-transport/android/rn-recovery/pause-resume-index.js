import React, { useEffect } from 'react';
import { AppRegistry, Text } from 'react-native';
import { reportPauseResume, runPauseResumeFixture } from './pause-resume-fixture';

function PauseResumeEntry(props) {
  useEffect(() => {
    void runPauseResumeFixture(props).catch((error) => reportPauseResume('error', { error: String(error) }));
  }, [props.origin, props.reopening, props.productMap]);
  return <Text>합성 지도 팩 다운로드 중지·재개 시험</Text>;
}

AppRegistry.registerComponent('TripMapRecoveryQA', () => PauseResumeEntry);
