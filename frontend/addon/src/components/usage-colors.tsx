import { cn } from '@oakestra/ui';
import { CHART_COLOR_COUNT, seriesColor } from '@oakestra/ui/chart';
import { useMemo, useState } from 'react';

import type { UsageReport } from '../types';

/** A CSS color: one of the dashboard's chart tokens, so it follows the theme by itself. */
export type SeriesColor = string;

// A ninth hue is never invented: the backend folds the rest into "Other", which stays neutral so
// it never reads as a series of its own.
const OTHER_COLOR: SeriesColor = 'var(--muted-foreground)';

const ALL_SLOTS = Array.from({ length: CHART_COLOR_COUNT }, (_, slot) => slot);

/**
 * One color per series, in the report's order (also the order of its groups). A group keeps its
 * slot across refetches and filters, so colors don't jump around; `assignSeriesColors` would
 * reassign them whenever the set of groups changes. Kept out of usage-chart so the list can use it
 * without pulling in recharts.
 */
export function useSeriesColors(report: UsageReport): SeriesColor[] {
  // A cache that lives as long as the component, mutated while rendering on purpose: a ref would be
  // the usual home, but refs may not be read during render.
  const [slots] = useState(() => new Map<string, number>());
  return useMemo(
    () => {
      const prefix = `${report.group_by}:`;
      // Only one grouping is on screen at a time, so the others' slots are free to reuse.
      const used = new Set([...slots].filter(([id]) => id.startsWith(prefix)).map(([, s]) => s));
      const shown = new Set<number>();
      for (const series of report.series) {
        const slot = slots.get(prefix + series.key);
        if (series.other || slot === undefined) continue;
        // Two groups can share a slot when one of them was gone while the other got it.
        if (shown.has(slot)) slots.delete(prefix + series.key);
        shown.add(slot);
      }
      return report.series.map((series, i) => {
        if (series.other) return OTHER_COLOR;
        const id = prefix + series.key;
        let slot = slots.get(id);
        if (slot === undefined) {
          // Slots of groups that are gone are taken over only once no other is left.
          slot = ALL_SLOTS.find((s) => !used.has(s)) ?? ALL_SLOTS.find((s) => !shown.has(s));
          slot ??= i % CHART_COLOR_COUNT;
          slots.set(id, slot);
          used.add(slot);
          shown.add(slot);
        }
        return seriesColor(slot);
      });
    },
    [report.group_by, report.series, slots],
  );
}

export function Swatch({ color, className }: { color: SeriesColor; className?: string }) {
  return (
    <span
      aria-hidden
      style={{ backgroundColor: color }}
      className={cn('oakai:inline-block oakai:size-2.5 oakai:shrink-0 oakai:rounded-sm', className)}
    />
  );
}
