import { UserFacingError } from '../domain/userFacingError';
import * as ImagePicker from 'expo-image-picker';
import { File, Directory, Paths } from 'expo-file-system';
import * as Crypto from 'expo-crypto';
import type { Photo } from '../domain/types';
import { getRepository } from '../storage/database';
import { localAttachment } from './attachment.native';

async function visitRepository(expectedOwnerId?: string) {
  const repository = await getRepository();
  if (expectedOwnerId !== undefined && repository.ownerId !== expectedOwnerId)
    throw new UserFacingError('계정이 바뀌었습니다. 방문 기록을 다시 열어 주세요.');
  return repository;
}

export async function attachPhoto(visitId: string, expectedOwnerId?: string): Promise<boolean> {
  const repository = await visitRepository(expectedOwnerId);
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ['images'],
    quality: 0.85,
  });
  if (result.canceled || !result.assets[0]) return false;
  await visitRepository(repository.ownerId);
  const id = Crypto.randomUUID();
  const directory = new Directory(Paths.document, 'visit-photos');
  directory.create({ idempotent: true, intermediates: true });
  const asset = result.assets[0];
  const extension =
    asset.fileName
      ?.split('.')
      .pop()
      ?.toLowerCase()
      .match(/^(jpg|jpeg|png|heic|webp)$/)?.[0] ?? 'jpg';
  const file = new File(directory, `${id}.${extension}`);
  // iOS may change its container path during an update. Persist the relative path.
  const photo: Photo = {
    id,
    visitId,
    uri: `visit-photos/${id}.${extension}`,
    createdAt: Date.now(),
  };
  let owned = false;
  try {
    file.create();
    owned = true;
    await new File(asset.uri).copy(file, { overwrite: true });
    await repository.addPhoto(photo);
  } catch (error) {
    if (owned && file.exists) file.delete();
    throw error;
  }
  return true;
}
export function resolvePhotoUri(uri: string): string {
  return uri.startsWith('visit-photos/') ? new File(Paths.document, uri).uri : uri;
}
export async function removePhotoFiles(uris: string[]) {
  for (const uri of uris) {
    const file = localAttachment(uri);
    if (file?.exists) file.delete();
  }
}
