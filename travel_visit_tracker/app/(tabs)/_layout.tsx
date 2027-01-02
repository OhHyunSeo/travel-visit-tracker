import { Tabs } from 'expo-router';
import { tabIcon } from '../../src/ui/TabIcon';
import { colors, type } from '../../src/ui/theme';

const mapIcon = tabIcon('index');
const recordsIcon = tabIcon('records');
const collectionIcon = tabIcon('collection');
const settingsIcon = tabIcon('settings');
export default function TabLayout() {
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: colors.mint,
        tabBarInactiveTintColor: colors.muted,
        tabBarStyle: { backgroundColor: colors.surface, borderTopColor: colors.border },
        tabBarLabelStyle: type.label,
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: '내 지도',
          tabBarIcon: mapIcon,
        }}
      />
      <Tabs.Screen
        name="records"
        options={{
          title: '기록',
          tabBarIcon: recordsIcon,
        }}
      />
      <Tabs.Screen
        name="collection"
        options={{
          title: '수집 현황',
          tabBarIcon: collectionIcon,
        }}
      />
      <Tabs.Screen
        name="settings"
        options={{
          title: '설정',
          tabBarIcon: settingsIcon,
        }}
      />
    </Tabs>
  );
}
