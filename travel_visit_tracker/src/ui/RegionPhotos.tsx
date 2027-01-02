import { Fragment, useState, type ReactElement } from 'react';
import {
  FlatList,
  Image,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import type { Photo } from '../domain/types';
import { Button } from './Button';
import { photoOpenError } from './backupSummary';
import { colors, styles } from './theme';

// iOS presents the viewer in a separate controller with its own safe area.
const ViewerInsets = Platform.OS === 'ios' ? SafeAreaProvider : Fragment;

function Thumbnail({
  photo,
  label,
  held,
  open,
}: {
  photo: Photo;
  label: string;
  held: boolean;
  open: () => void;
}) {
  const [failed, setFailed] = useState(false);
  return (
    <Pressable
      style={gallery.thumbnail}
      accessibilityRole="button"
      accessibilityLabel={`${label}${failed ? ' · 사진 열기 실패' : ''} 크게 보기`}
      onPress={open}
    >
      {failed ? (
        <Text style={gallery.failed} accessible={false}>
          사진을 열 수 없어요
        </Text>
      ) : (
        <Image
          source={{ uri: photo.uri }}
          style={StyleSheet.absoluteFill}
          accessible={false}
          onError={() => setFailed(true)}
        />
      )}
      {held && (
        <Text style={gallery.held} accessible={false}>
          전송 보류
        </Text>
      )}
    </Pressable>
  );
}

function PhotoFrame({
  photo,
  label,
  held,
  unavailable,
  scrollable,
  failed,
  onError,
}: {
  photo: Photo;
  label: string;
  held: boolean;
  unavailable: boolean;
  scrollable: boolean;
  failed: boolean;
  onError: () => void;
}) {
  return (
    <View style={[gallery.frame, scrollable && failed && gallery.expandError]}>
      {failed ? (
        <Text style={styles.body} accessibilityLiveRegion="polite">
          {photoOpenError(photo.uri, held, unavailable)}
        </Text>
      ) : (
        <Image
          source={{ uri: photo.uri }}
          style={StyleSheet.absoluteFill}
          resizeMode="contain"
          accessibilityLabel={label}
          onError={onError}
        />
      )}
    </View>
  );
}

export function RegionPhotos({
  regionName,
  photos,
  heldPhotoIds,
  unavailablePhotoIds,
  photoAction,
  header,
  footer,
}: {
  regionName: string;
  photos: Photo[];
  heldPhotoIds?: ReadonlySet<string>;
  unavailablePhotoIds?: ReadonlySet<string>;
  photoAction?: (photo: Photo) => ReactElement;
  header: ReactElement;
  footer: ReactElement;
}) {
  // The frame moves between parents on rotation. Keep errors with this opening of the photo.
  const [selection, setSelection] = useState<{
    id: string;
    uri: string;
    failed: boolean;
  } | null>(null);
  const select = (photo: Photo) => setSelection({ id: photo.id, uri: photo.uri, failed: false });
  const close = () => setSelection(null);
  const { fontScale } = useWindowDimensions();
  const [wide, setWide] = useState(false);
  // At large text sizes even the error message can exceed a landscape viewport.
  const largeText = fontScale >= 1.4;
  const sideBySide = wide && !largeText;
  const compactHeader = sideBySide || largeText;
  const index = photos.findIndex((photo) => photo.id === selection?.id);
  const selected = photos[index];
  if (selection && selected?.uri !== selection.uri) {
    if (selected) select(selected);
    else close();
  }
  const position = (i: number) =>
    `${regionName} 사진 ${photos.length}장 중 ${i + 1}번째${heldPhotoIds?.has(photos[i].id) ? ' · 전송 보류' : ''}`;
  const frame = selected && (
    <PhotoFrame
      key={`frame:${selected.id}:${selected.uri}`}
      photo={selected}
      label={position(index)}
      held={!!heldPhotoIds?.has(selected.id)}
      unavailable={!!unavailablePhotoIds?.has(selected.id)}
      scrollable={!sideBySide}
      failed={!!selection?.failed}
      onError={() =>
        setSelection((current) =>
          current && current === selection ? { ...current, failed: true } : current,
        )
      }
    />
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
          <Thumbnail
            key={photo.uri}
            photo={photo}
            label={position(i)}
            held={!!heldPhotoIds?.has(photo.id)}
            open={() => select(photo)}
          />
        )}
      />
      {selected && (
        <Modal
          visible
          animationType="fade"
          supportedOrientations={['portrait', 'landscape']}
          onRequestClose={close}
        >
          <ViewerInsets>
            <SafeAreaView
              style={styles.screen}
              accessibilityViewIsModal
              onAccessibilityEscape={close}
            >
              <View
                style={[gallery.viewer, sideBySide && gallery.landscape]}
                onLayout={({ nativeEvent: { layout } }) =>
                  setWide(layout.width >= 480 && layout.height < 480)
                }
              >
                {sideBySide && frame}
                <View style={[gallery.column, sideBySide && gallery.sidebar]}>
                  <View style={gallery.header}>
                    <Text
                      style={[styles.heading, gallery.caption]}
                      numberOfLines={compactHeader ? 1 : undefined}
                      adjustsFontSizeToFit={compactHeader}
                      accessibilityLiveRegion="polite"
                      accessibilityLabel={position(index)}
                    >
                      {compactHeader ? '' : regionName + ' · '}
                      {index + 1} / {photos.length}
                    </Text>
                    <Button title="닫기" secondary onPress={close} />
                  </View>
                  <ScrollView
                    style={gallery.content}
                    contentInsetAdjustmentBehavior="never"
                    contentContainerStyle={gallery.panel}
                  >
                    {!sideBySide && frame}
                    {photos.length > 1 && (
                      <View style={largeText ? gallery.stacked : gallery.controls}>
                        <View style={!largeText && gallery.control}>
                          <Button
                            title="이전 사진"
                            secondary
                            disabled={index === 0}
                            onPress={() => select(photos[index - 1])}
                          />
                        </View>
                        <View style={!largeText && gallery.control}>
                          <Button
                            title="다음 사진"
                            secondary
                            disabled={index === photos.length - 1}
                            onPress={() => select(photos[index + 1])}
                          />
                        </View>
                      </View>
                    )}
                    {!heldPhotoIds?.has(selected.id) &&
                      !unavailablePhotoIds?.has(selected.id) &&
                      photoAction?.(selected)}
                    {heldPhotoIds?.has(selected.id) && (
                      <Text style={{ color: colors.amber }}>
                        방문이 서버에서 삭제돼 이 사진의 전송을 보류했습니다.
                      </Text>
                    )}
                    <Text style={styles.body}>
                      {compactHeader ? regionName + ' · ' : ''}
                      {new Date(selected.createdAt).toLocaleDateString('ko-KR')} 첨부
                    </Text>
                  </ScrollView>
                </View>
              </View>
            </SafeAreaView>
          </ViewerInsets>
        </Modal>
      )}
    </>
  );
}

const gallery = StyleSheet.create({
  failed: { ...styles.body, padding: 8, textAlign: 'center' },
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
  column: { flex: 1, gap: 12 },
  sidebar: { flex: 0, width: '46%' },
  content: { flex: 1 },
  panel: { flexGrow: 1, gap: 12 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  caption: { flex: 1 },
  frame: { flex: 1, minHeight: 156, alignItems: 'center', justifyContent: 'center' },
  expandError: { flexBasis: 'auto' },
  stacked: { gap: 12 },
  controls: { flexDirection: 'row', gap: 12 },
  control: { flex: 1 },
});
