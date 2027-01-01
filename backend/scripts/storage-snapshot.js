// Offline only. Stop the test server before copying the SQLite database and its attachments.
const fs = require('node:fs/promises');
const { createReadStream, constants } = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const { OperatorError, diagnostic } = require('../src/diagnostics');

function storage(root) {
  return { dbPath: path.join(root, 'database.sqlite'), uploadsDir: path.join(root, 'uploads') };
}
const manifestName = 'trip-painting.snapshot.json';
async function directory(dir) {
  if (!(await fs.lstat(dir)).isDirectory()) throw new OperatorError('Expected a regular directory.');
}
async function regular(file) {
  if (!(await fs.lstat(file)).isFile()) throw new OperatorError('Expected a regular file.');
}
async function checkSidecars(dbPath) {
  await regular(dbPath);
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try {
      await fs.lstat(dbPath + suffix);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    throw new OperatorError('SQLite sidecar present. Stop the server and check the database first.');
  }
}
async function hash(file) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}
function attachments(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    if (
      db.prepare('PRAGMA user_version').get().user_version !== 3 ||
      db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get()
    )
      throw new OperatorError('Database version or integrity check failed.');
    return db
      .prepare(
        `
      SELECT filename,thumbnail_filename,sha256,byte_length FROM visit_photos
      UNION ALL SELECT filename,thumbnail_filename,NULL,NULL FROM photos
      ORDER BY filename,thumbnail_filename`,
      )
      .all();
  } finally {
    db.close();
  }
}

// Derive the file list from the database, never from paths supplied by a manifest.
async function inventory({ dbPath, uploadsDir }, target) {
  await checkSidecars(dbPath);
  await directory(uploadsDir);
  await directory(path.join(uploadsDir, 'thumbnails'));
  const digest = createHash('sha256');
  const dbHash = await hash(dbPath);
  digest.update(dbHash);
  if (target) await fs.copyFile(dbPath, target.dbPath, constants.COPYFILE_EXCL);
  const photos = attachments(target ? target.dbPath : dbPath);
  for (const { filename, thumbnail_filename, sha256, byte_length } of photos) {
    for (const [dir, name] of [
      ['', filename],
      ['thumbnails', thumbnail_filename],
    ]) {
      if (!/^[A-Za-z0-9_-]+\.(png|jpe?g)$/i.test(name))
        throw new OperatorError('Invalid stored photo filename.');
      const file = path.join(uploadsDir, dir, name);
      await regular(file);
      const fingerprint = await hash(file);
      if (
        !dir &&
        sha256 !== null &&
        (sha256 !== fingerprint || (await fs.stat(file)).size !== byte_length)
      )
        throw new OperatorError('Photo differs from its database record.');
      digest.update(JSON.stringify([dir, name, fingerprint]));
      if (target)
        await fs.copyFile(file, path.join(target.uploadsDir, dir, name), constants.COPYFILE_EXCL);
    }
  }
  await checkSidecars(dbPath);
  if (target && (await hash(dbPath)) !== dbHash) throw new OperatorError('Database changed during copy.');
  return { version: 1, photos: photos.length, sha256: digest.digest('hex') };
}

async function copyStorage(source, destination, expected) {
  const parent = await fs.realpath(path.dirname(path.resolve(destination)));
  const root = path.join(parent, path.basename(path.resolve(destination)));
  const protectedRoot = await fs.realpath(
    expected ? path.dirname(source.dbPath) : source.uploadsDir,
  );
  if (root.startsWith(protectedRoot + path.sep)) throw new OperatorError('Destination inside source.');
  await checkSidecars(source.dbPath);
  await fs.mkdir(root, { mode: 0o700 }); // Exclusive. Never replace a backup or a running store.
  const target = storage(root);
  const staged = { ...target, dbPath: path.join(root, 'incomplete.sqlite') };
  await fs.mkdir(path.join(target.uploadsDir, 'thumbnails'), { recursive: true, mode: 0o700 });
  const original = await inventory(source, staged);
  const copied = await inventory(staged);
  if (original.sha256 !== copied.sha256 || (expected && expected.sha256 !== copied.sha256))
    throw new OperatorError('Storage copy verification failed.');
  // Publish the database only after the last attachment has been verified.
  await fs.link(staged.dbPath, target.dbPath);
  await fs.unlink(staged.dbPath);
  if (!expected) {
    await fs.writeFile(path.join(root, manifestName), JSON.stringify(copied), {
      flag: 'wx',
      mode: 0o600,
    });
  }
  return copied;
}

async function backup(source, destination) {
  return copyStorage(source, destination);
}
async function verify(root) {
  await directory(root);
  const manifest = path.join(root, manifestName);
  await regular(manifest);
  const contents = await fs.readFile(manifest, 'utf8');
  let expected;
  try {
    expected = JSON.parse(contents);
  } catch {
    throw new OperatorError('Snapshot manifest is not valid JSON.');
  }
  const result = await inventory(storage(root));
  if (
    expected.version !== result.version ||
    expected.photos !== result.photos ||
    expected.sha256 !== result.sha256
  )
    throw new OperatorError('Snapshot verification failed.');
  return result;
}
async function retention(root) {
  await verify(root);
  const db = new DatabaseSync(storage(root).dbPath, { readOnly: true });
  try {
    // Each visits row represents one (user_id, id) pair, even when two owners reuse an ID.
    const counts = db
      .prepare(
        `SELECT COUNT(DISTINCT v.rowid) AS deletedVisits, COUNT(*) AS retainedPhotos,
                COUNT(p.filename) AS originalFiles, COUNT(p.thumbnail_filename) AS thumbnailFiles
           FROM visit_photos p JOIN visits v ON v.user_id=p.user_id AND v.id=p.visit_id
          WHERE v.deleted_at IS NOT NULL`,
      )
      .get();
    return { ...counts };
  } finally {
    db.close();
  }
}
async function restore(root, destination) {
  const expected = await verify(root);
  return copyStorage(storage(root), destination, expected);
}
async function main([command, ...args]) {
  if (command === 'backup' && args.length === 3)
    return backup({ dbPath: args[0], uploadsDir: args[1] }, args[2]);
  if (command === 'verify' && args.length === 1) return verify(args[0]);
  if (command === 'retention' && args.length === 1) return retention(args[0]);
  if (command === 'restore' && args.length === 2) return restore(args[0], args[1]);
  throw new OperatorError(
    'Usage: backup DB UPLOADS NEW_DIR | verify BACKUP | retention BACKUP | restore BACKUP NEW_DIR',
  );
}
if (require.main === module)
  main(process.argv.slice(2)).then(
    (result) => {
      if (process.argv[2] === 'retention') console.log(JSON.stringify(result));
      else console.log('Verified snapshot. Registered photos:', result.photos);
    },
    (error) => {
      console.error(diagnostic(error));
      process.exitCode = 1;
    },
  );
module.exports = { backup, verify, retention, restore, storage };
