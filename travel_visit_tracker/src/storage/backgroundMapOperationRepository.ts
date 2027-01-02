import {
  backgroundMapUuid,
  readBackgroundMapPackMetadata,
  type BackgroundMapPackMetadata,
} from '../domain/backgroundMapPack';
import { readBackgroundMapPlan } from '../domain/backgroundMapPlan';
import type { SqlConnection } from './repository';

export type BackgroundMapOperation = Readonly<{
  metadata: BackgroundMapPackMetadata;
  packId: string | null;
}>;

const maxStyleBytes = 96 * 1024;
const styleConstraint = (column: string) =>
  `CHECK (${column} IS NULL OR length(CAST(${column} AS BLOB)) BETWEEN 1 AND ${maxStyleBytes})`;

const additionalColumns = {
  style_json: `TEXT ${styleConstraint('style_json')}`,
  replacement_metadata: 'TEXT CHECK (length(replacement_metadata) <= 20000)',
  replacement_pack_id: 'TEXT CHECK (replacement_pack_id IS NULL OR length(replacement_pack_id) = 36)',
  replacement_style_json: `TEXT ${styleConstraint('replacement_style_json')}`,
  retired_metadata: 'TEXT CHECK (length(retired_metadata) <= 20000)',
  retired_pack_id: 'TEXT CHECK (retired_pack_id IS NULL OR length(retired_pack_id) = 36)',
  retired_style_json: `TEXT ${styleConstraint('retired_style_json')}`,
  removal_pending: 'INTEGER NOT NULL DEFAULT 0 CHECK (removal_pending IN (0,1))',
};

export type BackgroundMapPackBinding = Readonly<{
  metadata: BackgroundMapPackMetadata;
  packId: string;
  styleJson: string;
}>;

type BackgroundMapReplacement = Omit<BackgroundMapPackBinding, 'packId'> & {
  packId: string | null;
  removalPending?: true;
};

type RetiredBackgroundMap = BackgroundMapPackBinding & { removalPending?: true };

function bindingParameters({ metadata, packId, styleJson }: BackgroundMapPackBinding) {
  return [JSON.stringify(readBackgroundMapPackMetadata(metadata)), packId, styleJson] as const;
}

// The active and replacement map live together so one statement can switch what the app displays.
export class BackgroundMapOperationRepository {
  constructor(private readonly db: SqlConnection) {}

  async initialize(): Promise<void> {
    await this.db.exec(`
      CREATE TABLE IF NOT EXISTS background_map_operation (
        slot INTEGER PRIMARY KEY CHECK (slot = 1),
        metadata TEXT NOT NULL CHECK (length(metadata) <= 20000),
        pack_id TEXT CHECK (pack_id IS NULL OR length(pack_id) = 36),
        ${Object.entries(additionalColumns).map(([name, definition]) => `${name} ${definition}`).join(',\n        ')}
      );
    `);
    // A previous installation may already have a prepared operation in the original table.
    const columns = () =>
      this.db.all<{ name: string }>('PRAGMA table_info(background_map_operation)');
    const missing = (known: { name: string }[]) => Object.entries(additionalColumns)
      .filter(([name]) => !known.some((column) => column.name === name));
    if (missing(await columns()).length === 0) return;
    await this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [name, definition] of missing(await columns()))
        await this.db.exec(`ALTER TABLE background_map_operation ADD COLUMN ${name} ${definition}`);
      await this.db.exec('COMMIT');
    } catch (error) {
      await this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async current(): Promise<BackgroundMapOperation | null> {
    const row = await this.db.first<{ metadata: string; packId: string | null }>(
      'SELECT metadata, pack_id AS packId FROM background_map_operation WHERE slot=1',
    );
    if (!row) return null;
    if (row.metadata.length > 20000 || (row.packId !== null && !backgroundMapUuid.test(row.packId)))
      throw new Error('Invalid saved background map operation');
    return Object.freeze({
      metadata: readBackgroundMapPackMetadata(JSON.parse(row.metadata)),
      packId: row.packId,
    });
  }

  async prepare(
    metadata: BackgroundMapPackMetadata,
    styleJson: string | null = null,
  ): Promise<boolean> {
    const saved = JSON.stringify(readBackgroundMapPackMetadata(metadata));
    // The existing row wins even if a different operation begins at the same time.
    const result = await this.db.run(
      'INSERT INTO background_map_operation(slot, metadata, style_json) VALUES (1,?,?) ON CONFLICT(slot) DO NOTHING',
      saved,
      styleJson,
    );
    return result.changes === 1;
  }

  async styleForPack(packId: string) {
    if (!backgroundMapUuid.test(packId)) return null;
    const row = await this.db.first<{ metadata: string; styleJson: string }>(
      `SELECT metadata, style_json AS styleJson FROM background_map_operation
       WHERE slot=1 AND pack_id=? AND length(CAST(style_json AS BLOB)) BETWEEN 1 AND ${maxStyleBytes}`,
      packId,
    );
    return (
      row && {
        metadata: readBackgroundMapPackMetadata(JSON.parse(row.metadata)),
        styleJson: row.styleJson,
      }
    );
  }

  async preparedDownloadRecord(expected: BackgroundMapPackMetadata) {
    const saved = JSON.stringify(readBackgroundMapPackMetadata(expected));
    return this.db.first<{ metadata: string; styleJson: string }>(
      `SELECT metadata, style_json AS styleJson FROM background_map_operation
       WHERE slot=1 AND metadata=? AND pack_id IS NULL AND typeof(style_json)='text'
         AND length(CAST(style_json AS BLOB)) BETWEEN 1 AND ${maxStyleBytes}`,
      saved,
    );
  }

  async bindPack(expected: BackgroundMapPackMetadata, packId: string): Promise<boolean> {
    if (!backgroundMapUuid.test(packId)) throw new Error('Invalid background map SDK pack ID');
    const saved = JSON.stringify(readBackgroundMapPackMetadata(expected));
    const result = await this.db.run(
      'UPDATE background_map_operation SET pack_id=? WHERE slot=1 AND metadata=? AND (pack_id IS NULL OR pack_id=?)',
      packId,
      saved,
      packId,
    );
    return result.changes === 1;
  }

  async replacement(): Promise<BackgroundMapReplacement | null> {
    const row = await this.db.first<{
      metadata: string; packId: string | null; styleJson: string | null; removalPending: number;
    }>(
      `SELECT replacement_metadata AS metadata, replacement_pack_id AS packId,
              replacement_style_json AS styleJson, removal_pending AS removalPending
       FROM background_map_operation WHERE slot=1 AND replacement_metadata IS NOT NULL`,
    );
    if (!row) return null;
    if (!row.styleJson || (row.packId !== null && !backgroundMapUuid.test(row.packId)))
      throw new Error('Invalid saved replacement background map');
    return {
      packId: row.packId,
      styleJson: row.styleJson,
      metadata: readBackgroundMapPackMetadata(JSON.parse(row.metadata)),
      ...(row.removalPending === 1 ? { removalPending: true as const } : {}),
    };
  }

  async retired(): Promise<RetiredBackgroundMap | null> {
    const row = await this.db.first<{
      metadata: string; packId: string | null; styleJson: string | null; removalPending: number;
    }>(
      `SELECT retired_metadata AS metadata, retired_pack_id AS packId,
              retired_style_json AS styleJson, removal_pending AS removalPending
       FROM background_map_operation WHERE slot=1 AND retired_metadata IS NOT NULL`,
    );
    if (!row) return null;
    if (!row.styleJson || !row.packId || !backgroundMapUuid.test(row.packId))
      throw new Error('Invalid previous background map');
    return {
      packId: row.packId,
      styleJson: row.styleJson,
      metadata: readBackgroundMapPackMetadata(JSON.parse(row.metadata)),
      ...(row.removalPending === 1 ? { removalPending: true as const } : {}),
    };
  }

  async stageReplacement(
    active: BackgroundMapPackBinding,
    metadata: BackgroundMapPackMetadata,
    styleJson: string,
  ): Promise<boolean> {
    if (!backgroundMapUuid.test(active.packId) || active.metadata.operationId === metadata.operationId) return false;
    const saved = JSON.stringify(readBackgroundMapPackMetadata(metadata));
    const from = readBackgroundMapPlan(active.metadata.plan);
    const to = readBackgroundMapPlan(metadata.plan);
    if (
      from.regionId !== to.regionId ||
      from.boundaryPackId !== to.boundaryPackId ||
      from.boundaryPackVersion !== to.boundaryPackVersion ||
      from.minZoom !== to.minZoom ||
      from.maxZoom !== to.maxZoom ||
      (from.revision.styleSha256 === to.revision.styleSha256 && from.revision.tileVersion === to.revision.tileVersion)
    )
      return false;
    const result = await this.db.run(
      `UPDATE background_map_operation SET replacement_metadata=?, replacement_style_json=?
       WHERE slot=1 AND metadata=? AND pack_id=? AND style_json=?
       AND replacement_metadata IS NULL AND retired_metadata IS NULL AND removal_pending=0`,
      saved,
      styleJson,
      ...bindingParameters(active),
    );
    return result.changes === 1;
  }

  async bindReplacementPack(
    active: BackgroundMapPackBinding,
    replacement: Omit<BackgroundMapPackBinding, 'packId'>,
    packId: string,
  ): Promise<boolean> {
    if (!backgroundMapUuid.test(packId) || packId === active.packId) return false;
    const candidate = bindingParameters({ ...replacement, packId });
    const result = await this.db.run(
      `UPDATE background_map_operation SET replacement_pack_id=?
       WHERE slot=1 AND metadata=? AND pack_id=? AND style_json=?
       AND replacement_metadata=? AND replacement_style_json=?
       AND (replacement_pack_id IS NULL OR replacement_pack_id=?) AND removal_pending=0`,
      packId,
      ...bindingParameters(active),
      candidate[0],
      candidate[2],
      packId,
    );
    return result.changes === 1;
  }

  async clearUnboundReplacement(
    active: BackgroundMapPackBinding,
    replacement: Omit<BackgroundMapPackBinding, 'packId'>,
  ): Promise<boolean> {
    const metadata = JSON.stringify(readBackgroundMapPackMetadata(replacement.metadata));
    const result = await this.db.run(
      `UPDATE background_map_operation SET replacement_metadata=NULL, replacement_style_json=NULL
       WHERE slot=1 AND metadata=? AND pack_id=? AND style_json=? AND removal_pending=0
       AND replacement_metadata=? AND replacement_style_json=? AND replacement_pack_id IS NULL`,
      ...bindingParameters(active),
      metadata,
      replacement.styleJson,
    );
    return result.changes === 1;
  }

  async activateReplacement(
    active: BackgroundMapPackBinding,
    replacement: BackgroundMapPackBinding,
  ): Promise<boolean> {
    if (active.packId === replacement.packId) return false;
    const result = await this.db.run(
      `UPDATE background_map_operation
       SET retired_metadata=metadata, retired_pack_id=pack_id, retired_style_json=style_json,
           metadata=replacement_metadata, pack_id=replacement_pack_id, style_json=replacement_style_json,
           replacement_metadata=NULL, replacement_pack_id=NULL, replacement_style_json=NULL
       WHERE slot=1 AND metadata=? AND pack_id=? AND style_json=? AND removal_pending=0 AND retired_metadata IS NULL
       AND replacement_metadata=? AND replacement_pack_id=? AND replacement_style_json=?`,
      ...bindingParameters(active),
      ...bindingParameters(replacement),
    );
    return result.changes === 1;
  }

  async reservePackRemoval(binding: BackgroundMapPackBinding): Promise<boolean> {
    const result = await this.db.run(
      `UPDATE background_map_operation SET removal_pending=1
       WHERE slot=1 AND metadata=? AND pack_id=? AND style_json=?
       AND replacement_metadata IS NULL AND retired_metadata IS NULL`,
      ...bindingParameters(binding),
    );
    return result.changes === 1;
  }

  async reserveReplacementRemoval(
    active: BackgroundMapPackBinding,
    replacement: BackgroundMapPackBinding,
  ): Promise<boolean> {
    const result = await this.db.run(
      `UPDATE background_map_operation SET removal_pending=1
       WHERE slot=1 AND metadata=? AND pack_id=? AND style_json=?
       AND replacement_metadata=? AND replacement_pack_id=? AND replacement_style_json=?`,
      ...bindingParameters(active),
      ...bindingParameters(replacement),
    );
    return result.changes === 1;
  }

  async clearRemovedReplacement(
    active: BackgroundMapPackBinding,
    replacement: BackgroundMapPackBinding,
  ): Promise<boolean> {
    const result = await this.db.run(
      `UPDATE background_map_operation
       SET replacement_metadata=NULL, replacement_pack_id=NULL, replacement_style_json=NULL, removal_pending=0
       WHERE slot=1 AND metadata=? AND pack_id=? AND style_json=? AND removal_pending=1
       AND replacement_metadata=? AND replacement_pack_id=? AND replacement_style_json=?`,
      ...bindingParameters(active),
      ...bindingParameters(replacement),
    );
    return result.changes === 1;
  }

  async reserveRetiredRemoval(active: BackgroundMapPackBinding, previous: BackgroundMapPackBinding) {
    if (active.packId === previous.packId) return false;
    const result = await this.db.run(
      `UPDATE background_map_operation SET removal_pending=1
       WHERE slot=1 AND metadata=? AND pack_id=? AND style_json=? AND replacement_metadata IS NULL
       AND retired_metadata=? AND retired_pack_id=? AND retired_style_json=?`,
      ...bindingParameters(active),
      ...bindingParameters(previous),
    );
    return result.changes === 1;
  }

  async clearRemovedRetired(active: BackgroundMapPackBinding, previous: BackgroundMapPackBinding) {
    if (active.packId === previous.packId) return false;
    const result = await this.db.run(
      `UPDATE background_map_operation
       SET retired_metadata=NULL, retired_pack_id=NULL, retired_style_json=NULL, removal_pending=0
       WHERE slot=1 AND metadata=? AND pack_id=? AND style_json=? AND removal_pending=1 AND replacement_metadata IS NULL
       AND retired_metadata=? AND retired_pack_id=? AND retired_style_json=?`,
      ...bindingParameters(active),
      ...bindingParameters(previous),
    );
    return result.changes === 1;
  }

  async clearRemovedPack(
    expected: BackgroundMapPackMetadata,
    packId: string,
    styleJson: string,
  ): Promise<boolean> {
    if (!backgroundMapUuid.test(packId)) return false;
    const saved = JSON.stringify(readBackgroundMapPackMetadata(expected));
    const result = await this.db.run(
      `DELETE FROM background_map_operation
       WHERE slot=1 AND metadata=? AND pack_id=? AND style_json=?
       AND replacement_metadata IS NULL AND retired_metadata IS NULL AND removal_pending=1`,
      saved,
      packId,
      styleJson,
    );
    return result.changes === 1;
  }
}
