import { useState, type ReactElement } from 'react';
import {
  FlatList,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import type { Photo } from '../domain/types';
import { Button } from './Button';
import { photoOpenError } from './backupSummary';
import { colors, styles } from './theme';

function PhotoFrame({ photo, label }: { photo: Photo; label: string }) {
  const [failed, setFailed] = useState(false);
  return (
    <View style={gallery.frame}>
      {failed ? (
        <Text style={styles.body} accessibilityLiveRegion="polite">
          {photoOpenError(photo.uri)}
        </Text>
      ) : (
        <Image
          source={{ uri: photo.uri }}
          style={StyleSheet.absoluteFill}
          resizeMode="contain"
          accessibilityLabel={label}
          onError={() => setFailed(true)}
        />
      )}
    </View>
  );
}

export function RegionPhotos({
  regionName,
  photos,
  heldPhotoIds,
  header,
  footer,
}: {
  regionName: string;
  photos: Photo[];
  heldPhotoIds?: ReadonlySet<string>;
  header: ReactElement;
  footer: ReactElement;
}) {
  // Keep the selected photo stable when a newer attachment moves it down the list.
  const [selectedId, select] = useState<string | null>(null);
  const [sideBySide, setSideBySide] = useState(false);
  const index = photos.findIndex((photo) => photo.id === selectedId);
  const selected = photos[index];
  const close = () => select(null);
  const position = (i: number) =>
    `${regionName} 사진 ${photos.length}장 중 ${i + 1}번째${heldPhotoIds?.has(photos[i].id) ? ' · 전송 보류' : ''}`;
  const frame = selected && (
    <PhotoFrame key={selected.uri} photo={selected} label={position(index)} />
  );
  return (
    <>
      <FlatList
        data={photos}
        keyExtractor={(photo) => photo.id}
        numColumns={2}
        initialNumToRender={4}
        maxToRenderPerBatch={4}
        windowSize={5}
        contentContainerStyle={[styles.content, { gap: 0 }]}
        columnWrapperStyle={gallery.row}
        ListHeaderComponent={header}
        ListFooterComponent={footer}
        renderItem={({ item: photo, index: i }) => (
          <Pressable
            style={gallery.thumbnail}
            accessibilityRole="button"
            accessibilityLabel={`${position(i)} 크게 보기`}
            onPress={() => select(photo.id)}
          >
            <Image source={{ uri: photo.uri }} style={StyleSheet.absoluteFill} accessible={false} />
            {heldPhotoIds?.has(photo.id) && (
              <Text style={gallery.held} accessible={false}>
                전송 보류
              </Text>
            )}
          </Pressable>
        )}
      />
      {selected && (
        <Modal
          visible
          animationType="fade"
          supportedOrientations={['portrait', 'landscape']}
          onRequestClose={close}
        >
          <SafeAreaView
            style={styles.screen}
            accessibilityViewIsModal
            onAccessibilityEscape={close}
          >
            <View
              style={[gallery.viewer, sideBySide && gallery.landscape]}
              onLayout={({ nativeEvent: { layout } }) =>
                setSideBySide(layout.width >= 480 && layout.height < 480)
              }
            >
              {sideBySide && frame}
              <ScrollView
                style={sideBySide && gallery.sidebar}
                contentContainerStyle={gallery.panel}
              >
                <View style={gallery.header}>
                  <Text
                    style={[styles.heading, gallery.caption]}
                    accessibilityLiveRegion="polite"
                    accessibilityLabel={position(index)}
                  >
                    {sideBySide ? '' : regionName + ' · '}
                    {index + 1} / {photos.length}
                  </Text>
                  <Button title="닫기" secondary onPress={close} />
                </View>
                {!sideBySide && frame}
                {photos.length > 1 && (
                  <View style={gallery.controls}>
                    <View style={gallery.control}>
                      <Button
                        title="이전 사진"
                        secondary
                        disabled={index === 0}
                        onPress={() => select(photos[index - 1].id)}
                      />
                    </View>
                    <View style={gallery.control}>
                      <Button
                        title="다음 사진"
                        secondary
                        disabled={index === photos.length - 1}
                        onPress={() => select(photos[index + 1].id)}
                      />
                    </View>
                  </View>
                )}
                {heldPhotoIds?.has(selected.id) && (
                  <Text style={{ color: colors.amber }}>
                    방문이 서버에서 삭제돼 이 사진의 전송을 보류했습니다.
                  </Text>
                )}
                <Text style={styles.body}>
                  {sideBySide ? regionName + ' · ' : ''}
                  {new Date(selected.createdAt).toLocaleDateString('ko-KR')} 첨부
                </Text>
              </ScrollView>
            </View>
          </SafeAreaView>
        </Modal>
      )}
    </>
  );
}

const gallery = StyleSheet.create({
  held: {
    color: colors.amber,
    backgroundColor: colors.surface,
    alignSelf: 'flex-start',
    padding: 6,
  },
  row: { gap: 8, paddingBottom: 8 },
  thumbnail: {
    width: '48%',
    maxWidth: 180,
    aspectRatio: 1,
    borderRadius: 16,
    overflow: 'hidden',
    backgroundColor: colors.surface,
  },
  viewer: { flex: 1, padding: 12, gap: 12 },
  landscape: { flexDirection: 'row' },
  sidebar: { flexGrow: 0, width: '46%' },
  panel: { flexGrow: 1, gap: 12 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  caption: { flex: 1 },
  frame: { flex: 1, minHeight: 156, alignItems: 'center', justifyContent: 'center' },
  controls: { flexDirection: 'row', gap: 12 },
  control: { flex: 1 },
});
