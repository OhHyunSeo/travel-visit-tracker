import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { regions } from '../src/data/regions';
import { createBackgroundMapPackMetadata } from '../src/domain/backgroundMapPack';
import { planBackgroundMap } from '../src/domain/backgroundMapPlan';
import { loadSavedBackgroundMap } from '../src/services/backgroundMapDisplay';

const packId = '1b433638-83b7-4d7b-ae95-63c41f70abcd';
const plan = planBackgroundMap(regions[0].id, {
  styleSha256: 'a'.repeat(64),
  tileVersion: '20261028_120000_pt',
});
const style = { version: 8, sources: {}, layers: [{ id: 'background', type: 'background' }] };
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const provider = 'https://tiles.openfreemap.org';
const savedStyle = {
  ...style,
  glyphs: `${provider}/fonts/{fontstack}/{range}.pbf`,
  sprite: `${provider}/sprites/ofm_example/ofm`,
  sources: {
    openmaptiles: {
      type: 'vector',
      scheme: 'xyz',
      minzoom: 0,
      maxzoom: 14,
      bounds: [-180, -85, 180, 85],
      attribution: 'OpenFreeMap · OpenStreetMap',
      tiles: [`${provider}/planet/${plan.revision.tileVersion}/{z}/{x}/{y}.pbf`],
    },
    ne2_shaded: {
      type: 'raster',
      maxzoom: 6,
      tileSize: 256,
      tiles: [`${provider}/natural_earth/ne2sr/{z}/{x}/{y}.png`],
    },
  },
};

function setup(authoredStyle: unknown = style) {
  const styleJson = JSON.stringify(authoredStyle);
  const metadata = createBackgroundMapPackMetadata(plan, {
    operationId: '3b433638-83b7-4d7b-ae95-63c41f70abcd',
    tileJsonSha256: 'b'.repeat(64),
    localStyleSha256: digest(styleJson),
  });
  const saved = { styleJson, metadata };
  const dependencies = {
    canReadSavedMap: vi.fn(() => true),
    recover: vi.fn(async (): Promise<{ kind: string; packId?: string }> => ({
      kind: 'complete',
      packId,
    })),
    styleForPack: vi.fn(async (_id: string): Promise<typeof saved | null> => saved),
    digestStyle: async (value: string) => digest(value),
  };
  return { saved, dependencies };
}

function setupAlias() {
  const { saved, dependencies } = setup(savedStyle);
  const { operationId, localStyleSha256 } = saved.metadata;
  const prefix = `https://offline-style.trip-painting.invalid/v2/${operationId}/${localStyleSha256}/resource`;
  const alias = {
    ...savedStyle,
    glyphs: prefix + savedStyle.glyphs.slice(provider.length),
    sprite: prefix + savedStyle.sprite.slice(provider.length),
    sources: {
      openmaptiles: {
        ...savedStyle.sources.openmaptiles,
        tiles: savedStyle.sources.openmaptiles.tiles.map((tile) => prefix + tile.slice(provider.length)),
      },
      ne2_shaded: {
        ...savedStyle.sources.ne2_shaded,
        tiles: savedStyle.sources.ne2_shaded.tiles.map((tile) => prefix + tile.slice(provider.length)),
      },
    },
  };
  const resolveCompletedStyle = vi.fn(async (): Promise<unknown> => ({
    kind: 'alias',
    styleJSON: JSON.stringify(alias),
  }));
  return { saved, alias, dependencies: { ...dependencies, resolveCompletedStyle } };
}

describe('displaying a saved map', () => {
  it('provides the matching completed pack, style, region and zoom limits', async () => {
    const { dependencies } = setup();
    await expect(loadSavedBackgroundMap(dependencies)).resolves.toEqual({
      packId,
      regionId: plan.regionId,
      bounds: plan.bounds,
      minZoom: plan.minZoom,
      maxZoom: plan.maxZoom,
      style,
    });
    expect(dependencies.styleForPack).toHaveBeenCalledExactlyOnceWith(packId);
  });

  it('restricts the tile source coverage without changing the saved tile URL', async () => {
    const tiles = ['https://fixture.invalid/{z}/{x}/{y}.png'];
    const raster = { type: 'raster', tiles };
    const { dependencies } = setup({ ...style, sources: { raster } });
    const display = await loadSavedBackgroundMap(dependencies);
    expect(display?.style.sources.raster).toEqual({ ...raster, bounds: plan.bounds });
    expect(raster).toEqual({ type: 'raster', tiles });
  });

  it('leaves the SDK untouched when the native app cannot confirm cache-only operation', async () => {
    const { dependencies } = setup();
    dependencies.canReadSavedMap.mockReturnValue(false);
    await expect(loadSavedBackgroundMap(dependencies)).resolves.toBeNull();
    expect(dependencies.recover).not.toHaveBeenCalled();
  });

  it('does not publish a style after the cache-only capability changes', async () => {
    const { dependencies } = setup();
    dependencies.canReadSavedMap.mockReturnValueOnce(true).mockReturnValue(false);
    await expect(loadSavedBackgroundMap(dependencies)).resolves.toBeNull();
  });

  it('keeps the boundary map for incomplete, legacy or changed packs', async () => {
    const { saved, dependencies } = setup();
    dependencies.recover.mockResolvedValueOnce({ kind: 'incomplete', packId });
    await expect(loadSavedBackgroundMap(dependencies)).resolves.toBeNull();
    expect(dependencies.styleForPack).not.toHaveBeenCalled();
    dependencies.styleForPack.mockResolvedValueOnce(null);
    await expect(loadSavedBackgroundMap(dependencies)).resolves.toBeNull();
    dependencies.styleForPack.mockResolvedValueOnce({ ...saved, styleJson: '{}' });
    await expect(loadSavedBackgroundMap(dependencies)).resolves.toBeNull();
  });

  it('refuses a matching style that would replace the visit overlay source or layers', async () => {
    const source = setup({ ...style, sources: { regions: { type: 'geojson' } } });
    const layer = setup({ ...style, layers: [{ id: 'region-border', type: 'line' }] });
    await expect(loadSavedBackgroundMap(source.dependencies)).resolves.toBeNull();
    await expect(loadSavedBackgroundMap(layer.dependencies)).resolves.toBeNull();
  });

  it('keeps the operation aliases and limits vector rendering to the stored zoom range', async () => {
    const { saved, alias, dependencies } = setupAlias();
    const originalBytes = JSON.stringify(savedStyle);
    await expect(loadSavedBackgroundMap(dependencies)).resolves.toEqual({
      packId,
      regionId: plan.regionId,
      bounds: plan.bounds,
      minZoom: plan.minZoom,
      maxZoom: plan.maxZoom,
      style: {
        ...alias,
        sources: {
          openmaptiles: {
            ...alias.sources.openmaptiles,
            bounds: plan.bounds,
            minzoom: plan.minZoom,
          },
          ne2_shaded: { ...alias.sources.ne2_shaded, bounds: plan.bounds },
        },
      },
    });
    expect(dependencies.resolveCompletedStyle).toHaveBeenCalledExactlyOnceWith(
      packId,
      originalBytes,
      JSON.stringify(saved.metadata),
    );
    expect(saved.styleJson).toBe(originalBytes);
  });

  it('leaves the original provider addresses for a recognized legacy pack and for the existing Android path', async () => {
    const { dependencies } = setupAlias();
    dependencies.resolveCompletedStyle.mockResolvedValue({ kind: 'legacy' });
    const withoutResolver = await loadSavedBackgroundMap(setup(savedStyle).dependencies);
    expect(withoutResolver?.style.glyphs).toBe(savedStyle.glyphs);
    expect(withoutResolver?.style.sprite).toBe(savedStyle.sprite);
    expect(withoutResolver?.style.sources.openmaptiles).toMatchObject({
      tiles: savedStyle.sources.openmaptiles.tiles,
      bounds: plan.bounds,
      minzoom: savedStyle.sources.openmaptiles.minzoom,
    });
    expect(withoutResolver?.style.sources.ne2_shaded).toMatchObject({
      tiles: savedStyle.sources.ne2_shaded.tiles,
      bounds: plan.bounds,
    });
    await expect(loadSavedBackgroundMap(dependencies)).resolves.toEqual(withoutResolver);
  });

  it('does not call native if the original saved style fails its digest check', async () => {
    const { saved, dependencies } = setupAlias();
    dependencies.styleForPack.mockResolvedValue({ ...saved, styleJson: `${saved.styleJson} ` });
    await expect(loadSavedBackgroundMap(dependencies)).resolves.toBeNull();
    expect(dependencies.resolveCompletedStyle).not.toHaveBeenCalled();
  });

  it.each(['glyphs', 'sprite', 'vector', 'raster'] as const)(
    'rejects the returned style when its %s address differs',
    async (resource) => {
      const { saved, alias, dependencies } = setupAlias();
      const incorrect = {
        glyphs: {
          ...alias,
          glyphs: alias.glyphs.replace(saved.metadata.operationId, '1b433638-83b7-4d7b-ae95-63c41f70abcd'),
        },
        sprite: { ...alias, sprite: alias.sprite.replace(saved.metadata.localStyleSha256, '0'.repeat(64)) },
        vector: {
          ...alias,
          sources: { ...alias.sources, openmaptiles: savedStyle.sources.openmaptiles },
        },
        raster: {
          ...alias,
          sources: {
            ...alias.sources,
            ne2_shaded: {
              ...alias.sources.ne2_shaded,
              tiles: alias.sources.ne2_shaded.tiles.map((tile) => `${tile}?changed=1`),
            },
          },
        },
      };
      dependencies.resolveCompletedStyle.mockResolvedValue({
        kind: 'alias',
        styleJSON: JSON.stringify(incorrect[resource]),
      });
      await expect(loadSavedBackgroundMap(dependencies)).resolves.toBeNull();
    },
  );

  it.each([null, { kind: 'unavailable' }, { kind: 'alias', styleJSON: '{invalid-json' }])(
    'does not fall back to original provider addresses when native refuses or returns invalid data %j',
    async (result) => {
      const { dependencies } = setupAlias();
      dependencies.resolveCompletedStyle.mockResolvedValue(result);
      await expect(loadSavedBackgroundMap(dependencies)).resolves.toBeNull();
    },
  );

  it('keeps the visit overlay protected after resolving an alias style', async () => {
    const { alias, dependencies } = setupAlias();
    dependencies.resolveCompletedStyle.mockResolvedValue({
      kind: 'alias',
      styleJSON: JSON.stringify({ ...alias, layers: [{ id: 'region-fill', type: 'fill' }] }),
    });
    await expect(loadSavedBackgroundMap(dependencies)).resolves.toBeNull();
  });

  it('leaves the boundary map after native resolution fails or cache-only changes during its await', async () => {
    const { alias, dependencies } = setupAlias();
    dependencies.resolveCompletedStyle.mockRejectedValueOnce(new Error('Native resolver is unavailable'));
    await expect(loadSavedBackgroundMap(dependencies)).resolves.toBeNull();
    dependencies.resolveCompletedStyle.mockImplementationOnce(async () => {
      dependencies.canReadSavedMap.mockReturnValue(false);
      return { kind: 'alias', styleJSON: JSON.stringify(alias) };
    });
    await expect(loadSavedBackgroundMap(dependencies)).resolves.toBeNull();
    expect(dependencies.resolveCompletedStyle).toHaveBeenCalledTimes(2);
  });
});
