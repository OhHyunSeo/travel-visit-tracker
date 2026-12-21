import { useEffect } from 'react';
import { ActivityIndicator, AppState, ScrollView, Text, View } from 'react-native';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { useAppStore } from '../src/store/useAppStore';
import { checkTrackingHealth, onAppStateChange } from '../src/services/tracking';
import { colors, styles } from '../src/ui/theme';
import { Button } from '../src/ui/Button';

export default function RootLayout() {
  const ready = useAppStore((s) => s.ready),
    canOpenGuest = useAppStore((s) => s.canOpenGuest),
    error = useAppStore((s) => s.error);
  useEffect(() => {
    const requestBackup = () => {
      if (useAppStore.getState().ready) void useAppStore.getState().backupVisits(false);
    };
    void useAppStore.getState().initialize().then(requestBackup);
    const subscription = AppState.addEventListener('change', (state) => {
      // Do not restart an account's collector while login recovery is on screen.
      if (!useAppStore.getState().ready && state !== 'background') return;
      const operation = onAppStateChange(state)
        .then(() => {
          if (useAppStore.getState().ready) return useAppStore.getState().refresh();
        })
        .then(() => {
          if (state === 'active') requestBackup();
        });
      void operation.catch(() =>
        useAppStore.setState({ error: '위치 상태를 확인하지 못했습니다. 설정을 확인해 주세요.' }),
      );
    });
    let checking = false;
    const timer = setInterval(() => {
      if (checking) return;
      if (AppState.currentState === 'active' && useAppStore.getState().ready) {
        checking = true;
        void checkTrackingHealth()
          .then(() => useAppStore.getState().refresh())
          .then(requestBackup)
          .catch(() =>
            useAppStore.setState({
              error: '위치 상태를 확인하지 못했습니다. 설정을 확인해 주세요.',
            }),
          )
          .finally(() => {
            checking = false;
          });
      }
    }, 4000);
    return () => {
      subscription.remove();
      clearInterval(timer);
    };
  }, []);
  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      {!ready ? (
        <SafeAreaView style={styles.screen}>
          <ScrollView
            contentContainerStyle={[styles.content, { flexGrow: 1, justifyContent: 'center' }]}
          >
            {error ? (
              <>
                <Text style={styles.heading} accessibilityRole="header">
                  {canOpenGuest ? '저장된 계정을 열 수 없습니다' : '기록을 열 수 없습니다'}
                </Text>
                <Text style={styles.error}>{error}</Text>
                <Button
                  title="다시 시도"
                  onPress={() => {
                    void useAppStore.getState().initialize();
                  }}
                />
                {canOpenGuest && (
                  <>
                    <Text style={styles.body}>
                      게스트로 열면 계정의 자동 기록을 멈추고 이 기기의 게스트 기록만 보여 줍니다.
                      계정의 방문과 사진은 그대로 남습니다. 다시 로그인하기 전에는 앱을 열 때 이
                      안내가 다시 표시될 수 있습니다.
                    </Text>
                    <Button
                      title="게스트로 열기"
                      secondary
                      onPress={() => {
                        void useAppStore.getState().initialize('guest');
                      }}
                    />
                  </>
                )}
              </>
            ) : (
              <>
                <ActivityIndicator color={colors.mint} />
                <Text style={[styles.body, { textAlign: 'center' }]}>내 지도를 불러오는 중</Text>
              </>
            )}
          </ScrollView>
        </SafeAreaView>
      ) : (
        <>
          {error && (
            <SafeAreaView edges={['top']} style={{ backgroundColor: colors.surface, padding: 12 }}>
              <View style={{ gap: 8 }}>
                <Text style={styles.error}>{error}</Text>
                <Button
                  title="확인"
                  secondary
                  onPress={() => useAppStore.getState().clearError()}
                />
              </View>
            </SafeAreaView>
          )}
          <Stack
            screenOptions={{
              headerShown: false,
              contentStyle: { backgroundColor: colors.background },
            }}
          >
            <Stack.Screen name="(tabs)" />
          </Stack>
        </>
      )}
    </SafeAreaProvider>
  );
}
