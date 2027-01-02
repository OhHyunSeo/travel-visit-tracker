import { router } from 'expo-router';
import { Platform, Text } from 'react-native';
import { useAppStore } from '../store/useAppStore';
import { Button } from './Button';
import { visitGuide, type GuideContext } from './recordingStatus';
import { styles } from './theme';

export function VisitGuide({ context }: { context: GuideContext }) {
  const recording = useAppStore((s) => s.recording);
  const status = useAppStore((s) => s.status);
  const guide = visitGuide(context, { recording, status }, Platform.OS === 'web');
  return (
    <>
      <Text style={styles.body}>{guide.hint}</Text>
      <Button title={guide.action} onPress={() => router.navigate(guide.route)} />
    </>
  );
}
