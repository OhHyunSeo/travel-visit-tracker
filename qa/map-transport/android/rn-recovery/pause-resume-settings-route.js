import React, { useContext, useEffect, useState } from 'react';
import { ScrollView, Text } from 'react-native';
import { reportPauseResume, runPauseResumeFixture } from '../pause-resume-fixture';
import { PauseResumeSettingsContext } from '../pause-resume-settings-context';
import { BackgroundMapStatus } from '../src/ui/BackgroundMapStatus.native';

export default function PauseResumeSettingsRoute() {
  const inputs = useContext(PauseResumeSettingsContext);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    void runPauseResumeFixture(inputs, () => setReady(true))
      .catch((error) => reportPauseResume('error', { error: String(error) }));
  }, [inputs]);
  return (
    <ScrollView contentContainerStyle={{ padding: 16, paddingTop: 48 }}>
      {ready ? <BackgroundMapStatus /> : <Text>합성 지도 팩 준비 중</Text>}
    </ScrollView>
  );
}
