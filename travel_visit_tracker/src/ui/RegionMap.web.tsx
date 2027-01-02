import { View } from 'react-native';
import { memo } from 'react';
import { regions } from '../data/regions';
import { colors } from './theme';

// Only fill and stroke change with a visit. The bundled boundary geometry is fixed.
const outlines = regions.map((region) => {
  const geometry = region.feature.geometry;
  const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates;
  const d = polygons
    .flatMap((rings) =>
      rings.map(
        (ring) =>
          ring
            .map(
              (p, i) =>
                `${i ? 'L' : 'M'}${((p[0] - 124.5) * 62).toFixed(2)},${((38.7 - p[1]) * 78).toFixed(2)}`,
            )
            .join(' ') + ' Z',
      ),
    )
    .join(' ');
  return { region, d };
});

export const RegionMap = memo(function RegionMap({
  visited,
  pendingId,
  highlightedId,
  selected,
  onSelect,
}: {
  visited: Set<string>;
  pendingId?: string;
  highlightedId?: string;
  selected: string | null;
  onSelect(id: string): void;
}) {
  return (
    <View style={{ flex: 1 }}>
      <svg
        style={{ width: '100%', height: '100%' }}
        viewBox="0 0 340 420"
        aria-label="방문 지역 지도"
      >
        {outlines.map(({ region, d }) => {
          return (
            <path
              key={region.id}
              d={d}
              fillRule="evenodd"
              fill={
                visited.has(region.id)
                  ? colors.mint
                  : region.id === pendingId
                    ? colors.amber
                    : '#304a4a'
              }
              stroke={
                region.id === selected || region.id === highlightedId
                  ? '#fff'
                  : region.id === pendingId
                    ? colors.amber
                    : '#6d9290'
              }
              strokeWidth={region.id === selected || region.id === highlightedId ? 1.6 : 0.5}
              onClick={() => onSelect(region.id)}
              role="button"
              tabIndex={0}
              onKeyDown={(event) => {
                if (event.key === 'Enter') onSelect(region.id);
              }}
              aria-label={region.name}
            />
          );
        })}
      </svg>
    </View>
  );
});
