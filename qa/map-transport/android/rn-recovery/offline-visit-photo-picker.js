import * as ImagePicker from 'expo-image-picker';
import { File, Paths } from 'expo-file-system';

export function launchImageLibraryAsync(options) {
  if (!new File(Paths.document, 'qa-direct-photo-selection').exists)
    return ImagePicker.launchImageLibraryAsync(options);
  const photo = new File(Paths.document, 'qa-offline-photo.png');
  if (!photo.exists) throw new Error('The isolated fixture photo is missing');
  return Promise.resolve({ canceled: false, assets: [{ uri: photo.uri, fileName: 'qa-offline-photo.png' }] });
}
