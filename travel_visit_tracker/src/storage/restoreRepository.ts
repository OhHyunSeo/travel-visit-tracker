import type { SqlConnection, SqlValue } from './repository';
import {
  attachmentUri,
  emptyRestoreState,
  remotePhoto,
  remoteVisit,
  visitPage,
  photoPage,
  restoredPhotoUri,
  type RestoredPhotoFile,
  type RestoredFileCondition,
  type RemotePhoto,
  type RemoteVisit,
  type RestorePage,
  type RestoreState,
} from './restore';

type Current = () => boolean;
type Row = { id: string; revision: number; payload: string; state: string };
type FileRow = { uri: string; payload: string; state: string };
type Read = <T>(operation: () => Promise<T>) => Promise<T>;
type Write = <T>(current: Current, operation: () => Promise<T>) => Promise<T>;
const immutableVisit = (v: RemoteVisit) =>
  JSON.stringify([v.sessionId, v.regionId, v.startedAt, v.confirmedAt, v.source]);
const immutablePhoto = (v: RemotePhoto) => JSON.stringify({ ...v, revision: 0 });
const matchesPhoto = (row: Row | null, photo: RemotePhoto): boolean => {
  if (!row || row.id !== photo.id || row.revision !== photo.revision) return false;
  try {
    return JSON.stringify(remotePhoto(JSON.parse(row.payload))) === JSON.stringify(photo);
  } catch {
    return false;
  }
};
// Older v5 clients could stop after saving a deletion or holding it for local changes.
// Run in the database-open transaction, before any owner reads their queue.
export async function reconcileInterruptedDeletions(db: SqlConnection) {
  const rows = await db.all<Pick<Row, 'id' | 'revision' | 'payload'> & { owner: string }>(
    `SELECT v.owner_id AS owner,v.id,v.revision,v.payload FROM restore_visits v
      WHERE (v.state='pending' OR (v.state='blocked' AND v.problem='localChanges'))
      AND EXISTS (
        SELECT 1 FROM restore_photos p
        WHERE p.owner_id=v.owner_id AND p.state IN ('pending','blocked')
      )`,
  );
  const byOwner = new Map<string, Set<string>>();
  for (const row of rows) {
    let visit: RemoteVisit;
    try {
      visit = remoteVisit(JSON.parse(row.payload));
    } catch {
      continue;
    }
    if (visit.id !== row.id || visit.revision !== row.revision || visit.deletedAt === null)
      continue;
    const ids = byOwner.get(row.owner) ?? new Set<string>();
    ids.add(visit.id);
    byOwner.set(row.owner, ids);
  }
  for (const [owner, ids] of byOwner) await retireDeletedVisitDownloads(db, owner, ids);
}

// Called inside the transaction that deletes a visit, locally or during restore.
// The parent ID lives in the payload. Read the pending queue in bounded batches
// without advancing the download cursor or touching files and uploads.
export async function retireDeletedVisitDownloads(
  db: SqlConnection,
  ownerId: string,
  deletedVisits: ReadonlySet<string>,
) {
  let after = '';
  while (true) {
    const rows = await db.all<Pick<Row, 'id' | 'revision' | 'payload'>>(
      `SELECT id,revision,payload FROM restore_photos
       WHERE owner_id=? AND state IN ('pending','blocked') AND id>? ORDER BY id LIMIT 100`,
      ownerId,
      after,
    );
    const ids: string[] = [];
    for (const row of rows) {
      let photo: RemotePhoto;
      try {
        photo = remotePhoto(JSON.parse(row.payload));
      } catch {
        // An unreadable row is not evidence that its visit was deleted.
        continue;
      }
      if (
        photo.id === row.id &&
        photo.revision === row.revision &&
        deletedVisits.has(photo.visitId)
      )
        ids.push(row.id);
    }
    if (ids.length)
      await db.run(
        `UPDATE restore_photos SET state='deleted',problem=NULL
         WHERE owner_id=? AND state IN ('pending','blocked') AND id IN (${ids.map(() => '?').join(',')})`,
        ownerId,
        ...ids,
      );
    if (rows.length < 100) return;
    after = rows[rows.length - 1].id;
  }
}

export class RestoreRepository {
  constructor(
    private db: SqlConnection,
    readonly ownerId: string,
    private read: Read,
    private write: Write,
  ) {}
  private async ensure() {
    await this.db.run('INSERT OR IGNORE INTO restore_state(owner_id) VALUES (?)', this.ownerId);
  }
  // No queue row exists yet if a list request fails before the first page.
  private get listingKey() {
    return `${this.ownerId}:restoreListIncomplete`;
  }
  async beginListing(current: Current) {
    await this.write(current, async () => {
      await this.ensure();
      await this.db.run(
        "INSERT OR IGNORE INTO settings(key,value) VALUES (?, '1')",
        this.listingKey,
      );
    });
  }
  private async rows(table: 'visits' | 'photos', id: string) {
    return this.db.all<Record<string, SqlValue>>(
      `SELECT * FROM ${table} WHERE owner_id=? AND lower(id)=?`,
      this.ownerId,
      id,
    );
  }
  private async status(
    table: 'visits' | 'photos',
    id: string,
    state: string,
    problem: string | null,
  ) {
    await this.db.run(
      `UPDATE restore_${table} SET state=?,problem=? WHERE owner_id=? AND id=?`,
      state,
      problem,
      this.ownerId,
      id,
    );
  }
  private async scan(table: 'visit' | 'photo', revision: number) {
    await this.db.run(
      `UPDATE restore_state SET ${table}_scan=? WHERE owner_id=?`,
      revision,
      this.ownerId,
    );
  }
  // Read the current queue, not just the last restore problem. A page can have been
  // saved before an interruption, and older builds used localChanges for any conflict.
  private async photoHolds() {
    const rows = await this.db.all<{
      photoId: string | null;
      visitId: string;
      id: string;
      payload: string;
      revision: number;
    }>(
      `SELECT DISTINCT o.entity_id AS photoId,v.id AS visitId,r.id,r.payload,r.revision
       FROM visits v
       JOIN restore_visits r ON r.owner_id=v.owner_id AND r.id=lower(v.id)
       LEFT JOIN photos p ON p.owner_id=v.owner_id AND p.visit_id=v.id
       LEFT JOIN outbox o ON o.owner_id=p.owner_id AND o.entity_id=p.id
         AND o.entity_type='photo' AND o.operation='upsert'
       WHERE v.owner_id=?
         AND v.source='gps' AND v.deleted_at IS NULL AND r.state!='applied'
       ORDER BY photoId,visitId`,
      this.ownerId,
    );
    const heldPhotoIds: string[] = [];
    const serverDeletedVisitIds = new Set<string>();
    const unverifiedPhotoIds: string[] = [];
    for (const row of rows) {
      // An unreadable restore row must neither prevent startup nor authorize an upload.
      let visit: RemoteVisit;
      try {
        visit = remoteVisit(JSON.parse(row.payload));
      } catch {
        if (row.photoId) unverifiedPhotoIds.push(row.photoId);
        continue;
      }
      if (visit.id !== row.id || visit.revision !== row.revision) {
        if (row.photoId) unverifiedPhotoIds.push(row.photoId);
      } else if (visit.deletedAt !== null) {
        serverDeletedVisitIds.add(row.visitId);
        if (row.photoId) heldPhotoIds.push(row.photoId);
      }
    }
    return { heldPhotoIds, unverifiedPhotoIds, serverDeletedVisitIds: [...serverDeletedVisitIds] };
  }
  async state(): Promise<RestoreState> {
    return this.read(async () => {
      const s = await this.db.first<{
        listIncomplete: number;
        visitCursor: number;
        photoCursor: number;
        visitScan: number;
        photoScan: number;
        verifyScan: number;
      }>(
        `SELECT visit_cursor AS visitCursor,photo_cursor AS photoCursor,visit_scan AS visitScan,
          photo_scan AS photoScan,verify_scan AS verifyScan,
          EXISTS(SELECT 1 FROM settings WHERE key=?) AS listIncomplete
          FROM restore_state WHERE owner_id=?`,
        this.listingKey,
        this.ownerId,
      );
      const v = await this.db.first<{ count: number; blocked: number }>(
        "SELECT count(*) AS count,coalesce(sum(state='blocked'),0) AS blocked FROM restore_visits WHERE owner_id=? AND state!='applied'",
        this.ownerId,
      );
      const p = await this.db.first<{
        count: number;
        blocked: number;
        missing: number;
        invalid: string | null;
      }>(
        `SELECT count(*) AS count,coalesce(sum(state='blocked'),0) AS blocked,
                count(CASE WHEN problem='serverMissing' THEN 1 END) AS missing,
                group_concat(CASE WHEN state='blocked' AND problem='invalidFile' THEN id END) AS invalid
           FROM restore_photos WHERE owner_id=? AND state IN ('pending','blocked')`,
        this.ownerId,
      );
      const files = await this.db.first<{
        unchecked: number;
        damaged: number;
        queued: number;
        unavailable: string | null;
      }>(
        `SELECT count(CASE WHEN f.state='unchecked' THEN 1 END) AS unchecked,
                count(CASE WHEN f.state IN ('missing','damaged') AND r.state IS NOT 'deleted' THEN 1 END) AS damaged,
                group_concat(CASE WHEN f.state IN ('missing','damaged') AND r.state='deleted' THEN p.id END) AS unavailable,
                count(CASE WHEN f.state IN ('missing','damaged') AND r.state IN ('pending','blocked') THEN 1 END) AS queued
           FROM restore_files f
           JOIN photos p ON p.owner_id=f.owner_id AND p.id=f.photo_id AND p.uri=f.uri
           JOIN visits v ON v.owner_id=p.owner_id AND v.id=p.visit_id
           LEFT JOIN restore_photos r ON r.owner_id=f.owner_id AND r.id=f.photo_id
          WHERE f.owner_id=? AND v.deleted_at IS NULL AND v.source='gps'`,
        this.ownerId,
      );
      const unavailablePhotoIds = files?.unavailable?.split(',') ?? [];
      return {
        ...emptyRestoreState,
        ...s,
        listIncomplete: !!s?.listIncomplete,
        pendingVisits: v?.count ?? 0,
        pendingPhotos: p?.count ?? 0,
        blockedPhotos: p?.blocked ?? 0,
        invalidPhotoIds: p?.invalid?.split(',') ?? [],
        blocked: (v?.blocked ?? 0) + (p?.blocked ?? 0),
        ...(v?.count ? await this.photoHolds() : {}),
        uncheckedPhotos: files?.unchecked ?? 0,
        damagedPhotos: files?.damaged ?? 0,
        unavailablePhotos: unavailablePhotoIds.length,
        unavailablePhotoIds,
        missingOnServer: p?.missing ?? 0,
        queuedRepairs: files?.queued ?? 0,
      };
    });
  }
  async saveVisits(after: number, page: RestorePage<RemoteVisit>, current: Current) {
    const valid = visitPage(
      { visits: page.items, cursor: page.cursor, hasMore: page.hasMore },
      after,
    );
    await this.write(current, async () => {
      await this.ensure();
      const s = await this.db.first<{ cursor: number }>(
        'SELECT visit_cursor AS cursor FROM restore_state WHERE owner_id=?',
        this.ownerId,
      );
      if (s?.cursor !== after) throw Error('복원 조회 위치가 바뀌었습니다. 다시 이어받아 주세요.');
      for (const item of valid.items) {
        const old = await this.db.first<Row>(
          'SELECT * FROM restore_visits WHERE owner_id=? AND id=?',
          this.ownerId,
          item.id,
        );
        if (old) {
          const before = remoteVisit(JSON.parse(old.payload));
          if (
            item.revision <= old.revision ||
            (before.deletedAt !== null && item.deletedAt !== before.deletedAt) ||
            (before.sessionId !== null &&
              item.sessionId !== null &&
              immutableVisit(before) !== immutableVisit(item))
          )
            throw Error(
              '서버 방문의 변경 순서를 확인할 수 없습니다. 기존 복원 대기를 보존했습니다.',
            );
        }
        await this.db.run(
          "INSERT INTO restore_visits(owner_id,id,revision,payload,state) VALUES (?,?,?,?,'pending') ON CONFLICT(owner_id,id) DO UPDATE SET revision=excluded.revision,payload=excluded.payload,state='pending',problem=NULL",
          this.ownerId,
          item.id,
          item.revision,
          JSON.stringify(item),
        );
      }
      // The next page may fail before applyVisits runs. Commit the queue change with the cursor.
      const deleted = new Set(valid.items.filter((v) => v.deletedAt !== null).map((v) => v.id));
      if (deleted.size) await retireDeletedVisitDownloads(this.db, this.ownerId, deleted);
      await this.db.run(
        'UPDATE restore_state SET visit_cursor=? WHERE owner_id=?',
        valid.cursor,
        this.ownerId,
      );
    });
  }
  async savePhotos(after: number, page: RestorePage<RemotePhoto>, current: Current) {
    const valid = photoPage(
      { photos: page.items, cursor: page.cursor, hasMore: page.hasMore },
      after,
    );
    await this.write(current, async () => {
      await this.ensure();
      const s = await this.db.first<{ cursor: number }>(
        'SELECT photo_cursor AS cursor FROM restore_state WHERE owner_id=?',
        this.ownerId,
      );
      if (s?.cursor !== after) throw Error('사진 조회 위치가 바뀌었습니다. 다시 이어받아 주세요.');
      for (const item of valid.items) {
        const old = await this.db.first<Row>(
          'SELECT * FROM restore_photos WHERE owner_id=? AND id=?',
          this.ownerId,
          item.id,
        );
        if (
          old &&
          (item.revision <= old.revision ||
            immutablePhoto(remotePhoto(JSON.parse(old.payload))) !== immutablePhoto(item))
        )
          throw Error('서버 사진의 내용이 바뀌었습니다. 기존 복원 대기를 보존했습니다.');
        // A confirmed single-photo recovery can predate the first server list.
        // Only a matching, exclusively bound copy belongs in this run's file checks.
        const applied = !old && (await this.hasRecoveredCopy(item));
        await this.db.run(
          'INSERT INTO restore_photos(owner_id,id,revision,payload,state) VALUES (?,?,?,?,?) ON CONFLICT(owner_id,id) DO UPDATE SET revision=excluded.revision,payload=excluded.payload',
          this.ownerId,
          item.id,
          item.revision,
          JSON.stringify(item),
          applied ? 'applied' : 'pending',
        );
      }
      await this.db.run(
        'UPDATE restore_state SET photo_cursor=? WHERE owner_id=?',
        valid.cursor,
        this.ownerId,
      );
      // The last photo page follows all visit pages. Commit this with its cursor.
      if (!valid.hasMore) await this.db.run('DELETE FROM settings WHERE key=?', this.listingKey);
    });
  }
  private async localChanges(visitId: string) {
    return !!(await this.db.first(
      "SELECT 1 FROM outbox WHERE owner_id=? AND ((entity_type='visit' AND lower(entity_id)=?) OR (entity_type='photo' AND lower(entity_id) IN (SELECT lower(id) FROM photos WHERE owner_id=? AND lower(visit_id)=?))) LIMIT 1",
      this.ownerId,
      visitId,
      this.ownerId,
      visitId,
    ));
  }
  // A remote deletion hides this visit's photos from the server list. Recover
  // the check entry from the confirmed upload without advancing the list cursor.
  private async includeUnlistedCopies(visitId: string) {
    const rows = await this.db.all<RemotePhoto>(
      `SELECT p.id,p.visit_id AS visitId,p.created_at AS createdAt,m.revision,m.sha256,
              m.byte_length AS byteLength,m.mime_type AS mimeType,
              m.original_path AS originalPath,m.thumbnail_path AS thumbnailPath
         FROM photos p JOIN photo_backup_metadata m ON m.owner_id=p.owner_id AND m.photo_id=p.id
         JOIN restore_files f ON f.owner_id=p.owner_id AND f.photo_id=p.id AND f.uri=p.uri
        WHERE p.owner_id=? AND p.visit_id=? AND m.uploaded_at IS NOT NULL AND m.operation_id=p.id
          AND f.state='valid' AND NOT EXISTS
          (SELECT 1 FROM restore_photos r WHERE r.owner_id=p.owner_id AND r.id=p.id)`,
      this.ownerId,
      visitId,
    );
    let unverifiedCopy = false;
    for (const row of rows) {
      let photo: RemotePhoto;
      try {
        photo = remotePhoto(row);
      } catch {
        // Only isolate malformed receipt fields. Database and ownership errors must roll back.
        unverifiedCopy = true;
        continue;
      }
      if (!(await this.hasRecoveredCopy(photo))) {
        unverifiedCopy = true;
        continue;
      }
      await this.db.run(
        "INSERT INTO restore_photos(owner_id,id,revision,payload,state) VALUES (?,?,?,?,'applied')",
        this.ownerId,
        photo.id,
        photo.revision,
        JSON.stringify(photo),
      );
    }
    return unverifiedCopy;
  }
  async applyVisits(current: Current, limit = 100) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw Error('복원 처리 범위를 확인해 주세요.');
    return this.write(current, async () => {
      await this.ensure();
      const s = await this.db.first<{ scan: number }>(
        'SELECT visit_scan AS scan FROM restore_state WHERE owner_id=?',
        this.ownerId,
      );
      const rows = await this.db.all<Row>(
        "SELECT * FROM restore_visits WHERE owner_id=? AND state!='applied' AND revision>? ORDER BY revision LIMIT ?",
        this.ownerId,
        s?.scan ?? 0,
        limit,
      );
      let applied = 0;
      let unverifiedCopy = false;
      const deletedVisits = new Set<string>();
      for (const row of rows) {
        const v = remoteVisit(JSON.parse(row.payload)),
          locals = await this.rows('visits', v.id),
          local = locals[0];
        let problem: string | null = null;
        if (locals.length > 1 || (local && local.source !== 'gps')) problem = 'conflict';
        else if (await this.localChanges(v.id)) {
          problem = 'localChanges';
          if (v.deletedAt !== null) {
            deletedVisits.add(v.id);
            if (await this.includeUnlistedCopies(v.id)) unverifiedCopy = true;
          }
        } else if (v.deletedAt !== null) {
          deletedVisits.add(v.id);
          if (local && local.deleted_at === null)
            await this.db.run(
              'UPDATE visits SET deleted_at=? WHERE owner_id=? AND id=?',
              v.deletedAt,
              this.ownerId,
              local.id,
            );
        } else if (local) {
          const same =
            String(local.session_id).toLowerCase() === v.sessionId &&
            local.region_id === v.regionId &&
            local.started_at === v.startedAt &&
            local.confirmed_at === v.confirmedAt;
          if (local.deleted_at !== null) problem = 'localDeletion';
          else if (!same) problem = 'conflict';
        } else {
          const region = await this.db.first('SELECT 1 FROM regions WHERE id=?', v.regionId);
          const session = await this.db.first(
            'SELECT 1 FROM visits WHERE owner_id=? AND lower(session_id)=?',
            this.ownerId,
            v.sessionId,
          );
          if (!region) problem = 'region';
          else if (session) problem = 'conflict';
          else
            await this.db.run(
              "INSERT INTO visits(id,owner_id,session_id,region_id,started_at,confirmed_at,source) VALUES (?,?,?,?,?,?,'gps')",
              v.id,
              this.ownerId,
              v.sessionId,
              v.regionId,
              v.startedAt,
              v.confirmedAt,
            );
        }
        await this.status('visits', v.id, problem ? 'blocked' : 'applied', problem);
        await this.scan('visit', v.revision);
        if (!problem) applied++;
      }
      if (deletedVisits.size)
        await retireDeletedVisitDownloads(this.db, this.ownerId, deletedVisits);
      return { seen: rows.length, applied, lastRevision: rows.at(-1)?.revision ?? 0, unverifiedCopy };
    });
  }
  async rewindVisits(current: Current) {
    await this.write(current, async () => {
      await this.ensure();
      await this.scan('visit', 0);
    });
  }
  async nextPhotos(limit = 100): Promise<RemotePhoto[]> {
    return this.read(async () => {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
        throw Error('사진 복원 범위를 확인해 주세요.');
      const s = await this.db.first<{ scan: number }>(
        'SELECT photo_scan AS scan FROM restore_state WHERE owner_id=?',
        this.ownerId,
      );
      const rows = await this.db.all<Row>(
        "SELECT * FROM restore_photos WHERE owner_id=? AND state IN ('pending','blocked') AND revision>? ORDER BY revision LIMIT ?",
        this.ownerId,
        s?.scan ?? 0,
        limit,
      );
      return rows.map((r) => remotePhoto(JSON.parse(r.payload)));
    });
  }
  async rewindPhotos(current: Current) {
    await this.write(current, async () => {
      await this.ensure();
      await this.scan('photo', 0);
    });
  }
  async fileChecks(limit = 20): Promise<RestoredPhotoFile[]> {
    return this.read(async () => {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20)
        throw Error('사진 점검 범위를 확인해 주세요.');
      const scan = await this.db.first<{ scan: number }>(
        'SELECT verify_scan AS scan FROM restore_state WHERE owner_id=?',
        this.ownerId,
      );
      const rows = await this.db.all<{ payload: string; uri: string }>(
        "SELECT r.payload,p.uri FROM restore_files f JOIN photos p ON p.owner_id=f.owner_id AND p.id=f.photo_id AND p.uri=f.uri JOIN restore_photos r ON r.owner_id=p.owner_id AND r.id=p.id JOIN visits v ON v.owner_id=p.owner_id AND v.id=p.visit_id WHERE f.owner_id=? AND f.state IN ('unchecked','valid') AND r.state='applied' AND v.deleted_at IS NULL AND v.source='gps' AND r.revision>? ORDER BY r.revision LIMIT ?",
        this.ownerId,
        scan?.scan ?? 0,
        limit,
      );
      const result: RestoredPhotoFile[] = [];
      for (const row of rows) {
        const photo = remotePhoto(JSON.parse(row.payload));
        if (!(await this.fileBinding(photo, row.uri)))
          throw Error('다운로드 출처를 확인할 수 없어 기존 파일을 보존했습니다.');
        result.push({ photo, uri: row.uri });
      }
      return result;
    });
  }
  async rewindFileChecks(current: Current) {
    await this.write(current, async () => {
      await this.ensure();
      await this.db.run('UPDATE restore_state SET verify_scan=0 WHERE owner_id=?', this.ownerId);
    });
  }
  private async hasRecoveredCopy(photo: RemotePhoto) {
    const rows = await this.rows('photos', photo.id);
    const local = rows[0];
    if (
      rows.length !== 1 ||
      typeof local.uri !== 'string' ||
      String(local.visit_id).toLowerCase() !== photo.visitId ||
      local.created_at !== photo.createdAt
    )
      return false;
    return (await this.fileBinding(photo, local.uri))?.state === 'valid';
  }
  private async fileBinding(photo: RemotePhoto, uri: string): Promise<FileRow | null> {
    if (!restoredPhotoUri(uri)) return null;
    const bound = await this.db.first<FileRow>(
      'SELECT uri,payload,state FROM restore_files WHERE owner_id=? AND photo_id=? AND uri=?',
      this.ownerId,
      photo.id,
      uri,
    );
    if (!bound || bound.state === 'preserved') return null;
    try {
      if (immutablePhoto(remotePhoto(JSON.parse(bound.payload))) !== immutablePhoto(photo))
        return null;
    } catch {
      return null;
    }
    const references = await this.db.first<{ count: number }>(
      'SELECT count(*) AS count FROM photos WHERE uri=?',
      uri,
    );
    return references?.count === 1 ? bound : null;
  }
  async recordFileCheck(
    candidate: RestoredPhotoFile,
    condition: RestoredFileCondition,
    current: Current,
  ): Promise<boolean> {
    const photo = remotePhoto(candidate.photo);
    if (!restoredPhotoUri(candidate.uri) || !['valid', 'missing', 'damaged'].includes(condition))
      throw Error('사진 점검 자료를 확인할 수 없습니다.');
    return this.write(current, async () => {
      await this.ensure();
      const r = await this.db.first<Row>(
        'SELECT * FROM restore_photos WHERE owner_id=? AND id=?',
        this.ownerId,
        photo.id,
      );
      const photos = await this.rows('photos', photo.id),
        p = photos[0];
      const matches =
        r?.state === 'applied' &&
        matchesPhoto(r, photo) &&
        photos.length === 1 &&
        p.uri === candidate.uri &&
        String(p.visit_id).toLowerCase() === photo.visitId &&
        p.created_at === photo.createdAt &&
        (await this.fileBinding(photo, candidate.uri));
      // Do not let an obsolete check replace a newer path or prevent later items being checked.
      await this.db.run(
        'UPDATE restore_state SET verify_scan=max(verify_scan,?) WHERE owner_id=?',
        photo.revision,
        this.ownerId,
      );
      if (!matches) return false;
      await this.db.run(
        'UPDATE restore_files SET state=? WHERE owner_id=? AND photo_id=? AND uri=?',
        condition,
        this.ownerId,
        photo.id,
        candidate.uri,
      );
      if (condition !== 'valid') {
        const parent = await this.db.first<Row>(
          'SELECT * FROM restore_visits WHERE owner_id=? AND id=?',
          this.ownerId,
          photo.visitId,
        );
        if (parent && remoteVisit(JSON.parse(parent.payload)).deletedAt !== null) {
          await this.status('photos', photo.id, 'deleted', null);
          return true;
        }
        await this.status('photos', photo.id, 'pending', 'repair');
        await this.db.run(
          'UPDATE restore_state SET photo_scan=min(photo_scan,?) WHERE owner_id=?',
          photo.revision - 1,
          this.ownerId,
        );
      }
      return true;
    });
  }
  // A direct attachment is never enrolled in automatic file checks. Match the
  // upload acknowledgement, current local row and any downloaded server listing.
  private async uploaded(id: string): Promise<RestoredPhotoFile | null> {
    const row = await this.db.first<RemotePhoto & { uri: string; payload: string }>(
      `SELECT p.id,p.visit_id AS visitId,p.created_at AS createdAt,p.uri,
              m.serialized_payload AS payload,m.revision,m.sha256,m.byte_length AS byteLength,
              m.mime_type AS mimeType,m.original_path AS originalPath,m.thumbnail_path AS thumbnailPath
         FROM photos p JOIN visits v ON v.owner_id=p.owner_id AND v.id=p.visit_id
         JOIN photo_backup_metadata m ON m.owner_id=p.owner_id AND m.photo_id=p.id
        WHERE p.owner_id=? AND p.id=? AND v.source='gps' AND v.deleted_at IS NULL
          AND m.uploaded_at IS NOT NULL AND m.operation_id=p.id
          AND (SELECT count(*) FROM photos WHERE uri=p.uri)=1
          AND NOT EXISTS (SELECT 1 FROM restore_files WHERE uri=p.uri)`,
      this.ownerId,
      id,
    );
    if (!row || !attachmentUri(row.uri, row.id)) return null;
    const { uri, visitId, createdAt } = row;
    let photo: RemotePhoto;
    try {
      const original = JSON.parse(row.payload);
      if (
        original.id !== id ||
        original.visitId !== visitId ||
        original.uri !== uri ||
        original.createdAt !== createdAt
      )
        return null;
      photo = remotePhoto(row);
    } catch {
      return null;
    }
    if (await this.localChanges(visitId)) return null;
    const parent = await this.db.first<Row>(
      'SELECT * FROM restore_visits WHERE owner_id=? AND id=?',
      this.ownerId,
      visitId,
    );
    if (
      parent &&
      (parent.state !== 'applied' || remoteVisit(JSON.parse(parent.payload)).deletedAt !== null)
    )
      return null;
    const listed = await this.db.first<Row>(
      'SELECT * FROM restore_photos WHERE owner_id=? AND id=?',
      this.ownerId,
      id,
    );
    if (listed && (listed.state !== 'existing' || !matchesPhoto(listed, photo))) return null;
    return { photo, uri, uploaded: true };
  }
  uploadedAttachment(id: string) {
    return this.read(() => this.uploaded(id));
  }
  async completeAttachment(candidate: RestoredPhotoFile, uri: string, current: Current) {
    if (!restoredPhotoUri(uri) || !candidate.uploaded) return false;
    return this.write(current, async () => {
      const { photo } = candidate;
      const live = await this.uploaded(photo.id);
      if (
        !live ||
        live.uri !== candidate.uri ||
        JSON.stringify(live.photo) !== JSON.stringify(photo)
      )
        return false;
      if (
        await this.db.first(
          'SELECT 1 FROM photos WHERE uri=? UNION ALL SELECT 1 FROM restore_files WHERE uri=? LIMIT 1',
          uri,
          uri,
        )
      )
        return false;
      const changed = await this.db.run(
        'UPDATE photos SET uri=? WHERE owner_id=? AND id=? AND uri=?',
        uri,
        this.ownerId,
        photo.id,
        live.uri,
      );
      if (changed.changes !== 1) throw Error('사진 연결이 변경됐습니다.');
      const payload = JSON.stringify(photo);
      await this.db.run(
        `INSERT INTO restore_files(owner_id,photo_id,uri,payload,state)
         VALUES (?,?,?,?,'preserved'),(?,?,?,?,'valid')`,
        this.ownerId,
        photo.id,
        live.uri,
        payload,
        this.ownerId,
        photo.id,
        uri,
        payload,
      );
      // A fresh uploader may not have pulled the list yet. Do not advance its cursor.
      await this.status('photos', photo.id, 'applied', null);
      return true;
    });
  }
  private async disposition(
    photo: RemotePhoto,
  ): Promise<
    | { kind: 'download'; visitId: string; replaceUri: string | null }
    | { kind: 'blocked' | 'deleted' | 'existing'; problem: string | null; verified?: boolean }
  > {
    const r = await this.db.first<Row>(
      'SELECT * FROM restore_visits WHERE owner_id=? AND id=?',
      this.ownerId,
      photo.visitId,
    );
    if (r && remoteVisit(JSON.parse(r.payload)).deletedAt !== null)
      return { kind: 'deleted', problem: null };
    const parents = await this.rows('visits', photo.visitId),
      parent = parents[0];
    if (parent && parent.deleted_at !== null) return { kind: 'deleted', problem: null };
    if (!parent || parents.length !== 1 || r?.state !== 'applied' || parent.source !== 'gps')
      return { kind: 'blocked', problem: 'parent' };
    if (await this.localChanges(photo.visitId)) return { kind: 'blocked', problem: 'localChanges' };
    const photos = await this.rows('photos', photo.id);
    if (photos.length) {
      const p = photos[0];
      const matches =
        photos.length === 1 &&
        String(p.visit_id).toLowerCase() === photo.visitId &&
        p.created_at === photo.createdAt;
      if (!matches) return { kind: 'blocked', problem: 'conflict' };
      const binding = typeof p.uri === 'string' ? await this.fileBinding(photo, p.uri) : null;
      if (binding && ['missing', 'damaged'].includes(binding.state))
        return { kind: 'download', visitId: parent.id as string, replaceUri: p.uri as string };
      if (binding?.state === 'valid') return { kind: 'existing', problem: null, verified: true };
      return { kind: 'existing', problem: null };
    }
    return { kind: 'download', visitId: parent.id as string, replaceUri: null };
  }
  async photoDisposition(photo: RemotePhoto, current: Current) {
    const value = remotePhoto(photo);
    return this.write(current, async () => {
      const queued = await this.db.first<Row>(
        'SELECT * FROM restore_photos WHERE owner_id=? AND id=?',
        this.ownerId,
        value.id,
      );
      if (!queued || !matchesPhoto(queued, value) || !['pending', 'blocked'].includes(queued.state))
        return { kind: 'stale' as const };
      const result = await this.disposition(value);
      if (result.kind !== 'download') {
        await this.status(
          'photos',
          value.id,
          result.verified ? 'applied' : result.kind,
          result.problem,
        );
        await this.scan('photo', value.revision);
      }
      return result;
    });
  }
  async blockPhoto(
    photo: RemotePhoto,
    current: Current,
    problem: 'invalidFile' | 'serverMissing' = 'invalidFile',
  ) {
    await this.write(current, async () => {
      const value = remotePhoto(photo),
        queued = await this.db.first<Row>(
          'SELECT * FROM restore_photos WHERE owner_id=? AND id=?',
          this.ownerId,
          value.id,
        );
      if (!matchesPhoto(queued, value) || !queued) return;
      const changed = await this.db.run(
        "UPDATE restore_photos SET state=?,problem=? WHERE owner_id=? AND id=? AND payload=? AND state IN ('pending','blocked')",
        problem === 'serverMissing' ? 'pending' : 'blocked',
        problem,
        this.ownerId,
        photo.id,
        queued.payload,
      );
      if (changed.changes === 1) await this.scan('photo', photo.revision);
    });
  }
  async completePhoto(photo: RemotePhoto, uri: string, current: Current): Promise<boolean> {
    const value = remotePhoto(photo);
    if (!restoredPhotoUri(uri)) throw Error('복원 파일 경로를 확인할 수 없습니다.');
    return this.write(current, async () => {
      const queued = await this.db.first<Row>(
        'SELECT * FROM restore_photos WHERE owner_id=? AND id=?',
        this.ownerId,
        value.id,
      );
      if (!queued || !matchesPhoto(queued, value) || !['pending', 'blocked'].includes(queued.state))
        return false;
      const ready = await this.disposition(value);
      if (ready.kind !== 'download') {
        await this.status('photos', value.id, ready.kind, ready.problem);
        await this.scan('photo', value.revision);
        return false;
      }
      if (
        await this.db.first(
          'SELECT 1 FROM photos WHERE uri=? UNION ALL SELECT 1 FROM restore_files WHERE uri=? LIMIT 1',
          uri,
          uri,
        )
      )
        throw Error('기존 사진 경로를 재사용하지 않고 새 사본을 받아야 합니다.');
      if (ready.replaceUri) {
        if (ready.replaceUri === uri)
          throw Error('기존 파일을 덮어쓰지 않고 새 사본을 받아야 합니다.');
        const changed = await this.db.run(
          'UPDATE photos SET uri=? WHERE owner_id=? AND id=? AND uri=?',
          uri,
          this.ownerId,
          value.id,
          ready.replaceUri,
        );
        if (changed.changes !== 1)
          throw Error('사진 연결이 바뀌어 기존 파일과 복구 대기를 보존했습니다.');
        await this.db.run(
          "UPDATE restore_files SET state='preserved' WHERE owner_id=? AND photo_id=? AND uri=?",
          this.ownerId,
          value.id,
          ready.replaceUri,
        );
      } else
        await this.db.run(
          'INSERT INTO photos(id,owner_id,visit_id,uri,created_at) VALUES (?,?,?,?,?)',
          value.id,
          this.ownerId,
          ready.visitId,
          uri,
          value.createdAt,
        );
      await this.db.run(
        "INSERT INTO restore_files(owner_id,photo_id,uri,payload,state) VALUES (?,?,?,?,'valid')",
        this.ownerId,
        value.id,
        uri,
        JSON.stringify(value),
      );
      await this.status('photos', value.id, 'applied', null);
      await this.scan('photo', value.revision);
      return true;
    });
  }
  async fileReferenced(uri: string): Promise<boolean> {
    return this.read(
      async () => !!(await this.db.first('SELECT 1 FROM photos WHERE uri=? LIMIT 1', uri)),
    );
  }
}
