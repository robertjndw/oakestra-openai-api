import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { usageReport } from '../../test/backend';
import type { UsageReport } from '../types';
import { useSeriesColors } from './usage-colors';

const report = (groupBy: UsageReport['group_by'], keys: string[]): UsageReport =>
  usageReport({
    group_by: groupBy,
    series: keys.map((key) => ({ key, label: key, tokens: [], requests: [] })),
  });

const EIGHT = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

describe('useSeriesColors', () => {
  it('gives every group its own color after another grouping was shown', () => {
    const { result, rerender } = renderHook((r: UsageReport) => useSeriesColors(r), {
      initialProps: report('source', ['api_key', 'playground']),
    });
    const source = result.current;
    rerender(report('api_key', EIGHT));
    expect(new Set(result.current).size).toBe(8);
    rerender(report('source', ['api_key', 'playground']));
    expect(result.current).toEqual(source);
  });

  it('keeps colors apart when groups come and go', () => {
    const { result, rerender } = renderHook((r: UsageReport) => useSeriesColors(r), {
      initialProps: report('api_key', EIGHT),
    });
    const first = result.current;
    // The new key takes over the slot of "a", the only one that is not on screen.
    rerender(report('api_key', ['new', ...EIGHT.slice(1)]));
    expect(result.current).toEqual(first);
    rerender(report('api_key', ['new', 'a', ...EIGHT.slice(2)]));
    expect(new Set(result.current).size).toBe(8);
  });
});
