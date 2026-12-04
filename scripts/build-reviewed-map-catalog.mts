import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { readBackgroundMapCatalog, selectBackgroundMapCatalogRange } from '../travel_visit_tracker/src/domain/backgroundMapCatalog.ts';
import { backgroundMapMetadataMaxBytes, planBackgroundMapFromMetadata } from '../travel_visit_tracker/src/domain/backgroundMapMetadata.ts';

async function readLocalText(path: string) {
  const file = await open(path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > backgroundMapMetadataMaxBytes)
      throw new Error('Each input must be a nonempty local file of at most 64 KiB.');

    const bytes = new Uint8Array(stat.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const { bytesRead } = await file.read(bytes, size, bytes.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size !== stat.size) throw new Error('An input changed while it was being read.');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
  } finally {
    await file.close();
  }
}

async function build() {
  const paths = process.argv.slice(2);
  if (paths.length !== 3)
    throw new Error('Expected the review JSON, the style file and the TileJSON file, in that order.');
  const [reviewText, rawStyle, rawTileJson] = await Promise.all(paths.map(readLocalText));
  const review: unknown = JSON.parse(reviewText);
  if (!review || typeof review !== 'object' || Array.isArray(review)) throw new Error('Invalid review record.');

  const source = { ...review, rawStyle, rawTileJson };
  const catalog = readBackgroundMapCatalog(source);
  if (!catalog) throw new Error('Invalid or stale boundary, region, zoom or revision in the review record.');

  const digest = async (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
  const regions = [];
  for (const { regionId, minZoom, maxZoom } of catalog.regions) {
    const range = { regionId, minZoom, maxZoom };
    const selected = selectBackgroundMapCatalogRange(catalog, range);
    if (!selected) throw new Error('Invalid reviewed range.');
    await planBackgroundMapFromMetadata(regionId, selected.bytes, selected.reference, digest, minZoom, maxZoom);
    regions.push(range);
  }

  const { boundaryPackId, boundaryPackVersion } = review as Record<string, unknown>;
  process.stdout.write(JSON.stringify({
    schemaVersion: 1, boundaryPackId, boundaryPackVersion, reference: catalog.reference,
    regions, rawStyle, rawTileJson,
  }, null, 2) + '\n');
}

await build().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : 'Could not build the reviewed map catalog.'}\n`);
  process.exitCode = 1;
});
