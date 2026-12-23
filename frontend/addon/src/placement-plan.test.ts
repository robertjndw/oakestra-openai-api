import { describe, expect, it } from 'vitest';

import { deployment, model, node, pull } from '../test/backend';
import {
  capacity,
  dropBlocker,
  EMPTY_PLAN,
  lingeringRemovals,
  nodeBlocker,
  slotsOn,
  unlistedNodes,
  type Plan,
} from './placement-plan';
import type { Deployment, DeploymentState, Model } from './types';

const worker = node();
const removal: Plan = { added: [], removed: [deployment.id] };
const inState = (state: DeploymentState): Deployment => ({ ...deployment, state, error: '' });
const left = (state: DeploymentState, plan: Plan) => capacity(worker, slotsOn(worker, [inState(state)], [model], plan));

describe('capacity', () => {
  it.each(['pending', 'scheduling'] as const)('reserves the memory of a %s deployment', (state) => {
    expect(left(state, EMPTY_PLAN)).toEqual({ memoryFree: 32768 - 16384, memoryMax: 32768 });
  });

  it.each(['starting', 'ready', 'unhealthy', 'failed', 'deleting'] as const)(
    'leaves the reported figure alone for a %s deployment',
    (state) => {
      expect(left(state, EMPTY_PLAN)).toEqual({ memoryFree: 32768, memoryMax: 32768 });
    },
  );

  it.each(['starting', 'ready', 'unhealthy'] as const)('gives back the memory of a removed %s deployment', (state) => {
    expect(left(state, removal)).toEqual({ memoryFree: 32768 + 16384, memoryMax: 32768 + 16384 });
  });

  it.each(['pending', 'scheduling', 'failed'] as const)(
    'gives nothing back for a removed %s deployment, whose engine never ran',
    (state) => {
      expect(left(state, removal)).toEqual({ memoryFree: 32768, memoryMax: 32768 });
    },
  );

  it('refuses a second model that does not fit next to one still downloading', () => {
    const second: Model = { ...model, id: 'm2', name: 'second', memory_mb: 20000 };
    const slots = slotsOn(worker, [inState('scheduling')], [model], EMPTY_PLAN);
    expect(dropBlocker(worker, second, slots)).toMatch(/16 GB free/);
  });
});

describe('unlistedNodes', () => {
  it('stands in once for each node that has deployments but is not listed', () => {
    const on = (id: string, cluster: string, name: string): Deployment => ({ ...deployment, id, cluster, node: name });
    const missing = unlistedNodes(
      [worker],
      [on('d1', 'edge', 'worker-1'), on('d2', 'edge', 'gone'), on('d3', 'edge', 'gone'), on('d4', 'far', 'worker-1')],
    );
    expect(missing.map((n) => `${n.cluster}/${n.name}`)).toEqual(['edge/gone', 'far/worker-1']);
    expect(missing.map(nodeBlocker)).toEqual(Array(2).fill('Oakestra does not list this node right now.'));
  });
});

describe('lingeringRemovals', () => {
  const lingers = (d: Partial<Deployment>) => lingeringRemovals(removal, [{ ...deployment, ...d }]).length === 1;
  const error = 'The node keeps downloading in the background (model pull still in progress); Retry continues';

  it('includes a failed deployment whose node keeps downloading, with or without progress', () => {
    expect(lingers({ error })).toBe(true);
    expect(lingers({ error, pull: pull() })).toBe(true);
    expect(lingers({ error: 'image pull failed' })).toBe(false);
  });

  it('leaves out a download that was last seen finished', () => {
    expect(lingers({ error, pull: pull({ state: 'done' }) })).toBe(false);
    expect(lingers({ state: 'scheduling', phase: 'downloading', pull: pull({ state: 'done' }) })).toBe(false);
  });
});
