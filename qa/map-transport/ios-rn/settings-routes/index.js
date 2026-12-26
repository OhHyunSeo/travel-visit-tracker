import React from 'react';
import { useRouter } from 'expo-router';
import { ScrollView } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { BackgroundMapStatus } from '../product-source/ui/BackgroundMapStatus.native';
import { Button } from '../product-source/ui/Button';

export default function SettingsTrial() {
  const router = useRouter();
  return (
    <SafeAreaView style={{ flex: 1 }}>
      <ScrollView contentContainerStyle={{ padding: 16, gap: 12 }}>
        <BackgroundMapStatus />
        <Button secondary title="저장 지도 시험 표시" onPress={() => router.push('/map')} />
        <Button secondary title="오프라인 방문 시험" onPress={() => router.push('/visit')} />
        <Button secondary title="제품 지도 탭 열기" onPress={() => router.push('/product-map')} />
      </ScrollView>
    </SafeAreaView>
  );
}
