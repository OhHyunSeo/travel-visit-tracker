import { Directory, File, Paths } from 'expo-file-system';

// Both backup and deletion must stay inside the app's own attachment directory.
export function localAttachment(uri: string): File | null {
  const base = new Directory(Paths.document, 'visit-photos').uri.replace(/\/$/, '');
  const name = uri.startsWith('visit-photos/')
    ? uri.slice('visit-photos/'.length)
    : uri.startsWith(`${base}/`)
      ? uri.slice(base.length + 1)
      : '';
  if (!/^[a-zA-Z0-9_-]+\.(jpg|jpeg|png|heic|webp)$/i.test(name)) return null;
  return new File(Paths.document, 'visit-photos', name);
}
