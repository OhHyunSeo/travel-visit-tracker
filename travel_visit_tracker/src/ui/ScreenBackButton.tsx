import { router } from 'expo-router';
import { Button } from './Button';

export function ScreenBackButton() {
  return (
    <Button
      title={router.canGoBack() ? '뒤로 가기' : '내 지도 열기'}
      secondary
      onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
    />
  );
}
