import React, { useEffect, useState } from 'react';
import { Text } from 'react-native';
import { useRouter } from 'expo-router';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Camera, Map } from '@maplibre/maplibre-react-native';
import { getSavedBackgroundMap } from '../product-source/services/savedBackgroundMap.native';
import { Button } from '../product-source/ui/Button';

export default function OfflineMapTrial() {
  const router = useRouter();
  const [state, setState] = useState({ text: '저장 지도 읽는 중' });
  useEffect(() => {
    let active = true;
    const update = (saved) => {
      if (active) setState(saved ? { saved, text: '지도 엔진 렌더 대기' } : { text: '저장 지도 읽기 실패' });
    };
    void getSavedBackgroundMap().then(update, () => update(null));
    return () => { active = false; };
  }, []);
  const saved = state.saved;
  const center = saved ? [(saved.bounds[0] + saved.bounds[2]) / 2, (saved.bounds[1] + saved.bounds[3]) / 2] : null;
  return (
    <SafeAreaView style={{ flex: 1 }}>
      <Text accessibilityLabel={state.text}>{state.text}</Text>
      {saved && (
        <Map mapStyle={saved.style} attribution style={{ flex: 1 }}
          onDidFinishRenderingMapFully={() => setState(current => ({ ...current, text: '저장 지도 렌더 완료' }))}
          onDidFailLoadingMap={() => setState(current => ({ ...current, text: '저장 지도 렌더 실패' }))}>
          <Camera initialViewState={{ center, zoom: saved.minZoom }} minZoom={saved.minZoom} maxZoom={saved.maxZoom} />
        </Map>
      )}
      <Button secondary title="지도 설정으로 돌아가기" onPress={() => router.back()} />
    </SafeAreaView>
  );
}
