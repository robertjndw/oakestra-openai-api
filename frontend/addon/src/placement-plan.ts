import { plural } from '@oakestra/ui';

import { formatMb, isStarting } from './lib';
import type { Deployment, DeploymentState, Drain, Model, Node } from './types';

/** A model the user put on a node but has not applied yet. */
interface Assignment {
  modelId: string;
  cluster: string;
  node: string;
}

/** Staged changes: nothing reaches the backend until the user applies them. */
export interface Plan {
  added: Assignment[];
  /** Ids of existing deployments to remove. */
  removed: string[];
}

export const EMPTY_PLAN: Plan = { added: [], removed: [] };

export const planSize = (plan: Plan) => plan.added.length + plan.removed.length;

/** What sits on a node in the planned picture. */
export type Slot =
  | { kind: 'deployed'; model: Model | undefined; deployment: Deployment }
  | { kind: 'removing'; model: Model | undefined; deployment: Deployment }
  | { kind: 'added'; model: Model };

/**
 * A node as the board shows it. `unlisted` marks a stand-in for one that deployments sit on but
 * Oakestra does not report right now: it may be gone, or only its cluster out of reach.
 */
export interface BoardNode extends Node {
  unlisted?: boolean;
}

/** Node names are only unique within a cluster. */
export const nodeKey = (node: Node) => `${node.cluster}/${node.name}`;

const sameNode = (a: { cluster: string; node: string }, node: Node) =>
  a.cluster === node.cluster && a.node === node.name;

/** Stand-ins for the unlisted nodes that still have deployments, so those can be removed or retried. */
export function unlistedNodes(nodes: readonly Node[], deployments: readonly Deployment[]): BoardNode[] {
  const known = new Set(nodes.map(nodeKey));
  const missing: BoardNode[] = [];
  for (const d of deployments) {
    const node: BoardNode = {
      cluster: d.cluster,
      name: d.node,
      ip: '',
      architecture: '',
      active: false,
      vcpus: 0,
      memory_mb: 0,
      memory_total_mb: 0,
      vgpus: 0,
      vram_mb: 0,
      csi_drivers: [],
      modelpack_csi: false,
      unlisted: true,
    };
    if (known.has(nodeKey(node))) continue;
    known.add(nodeKey(node));
    missing.push(node);
  }
  return missing;
}

export function slotsOn(
  node: Node,
  deployments: readonly Deployment[],
  models: readonly Model[],
  plan: Plan,
): Slot[] {
  const byId = new Map(models.map((model) => [model.id, model]));
  const slots: Slot[] = deployments
    .filter((d) => sameNode(d, node))
    .map((deployment) => ({
      kind: plan.removed.includes(deployment.id) ? 'removing' : 'deployed',
      model: byId.get(deployment.model_id),
      deployment,
    }));
  for (const a of plan.added) {
    const model = byId.get(a.modelId);
    if (model && sameNode(a, node)) slots.push({ kind: 'added', model });
  }
  return slots;
}

// Before its engine runs, a deployment is not in the free memory Oakestra reports.
const NOT_RUNNING_YET: ReadonlySet<DeploymentState> = new Set(['pending', 'scheduling']);
const RUNNING: ReadonlySet<DeploymentState> = new Set(['starting', 'ready', 'unhealthy']);

interface Capacity {
  /** Free memory once the plan is applied and what is on its way has started. */
  memoryFree: number;
  /** The most memory the plan could free up: what is free now plus what planned removals release. */
  memoryMax: number;
}

/**
 * What a node has left under the plan. Oakestra reports free memory, which already accounts for
 * the engines running there. So a deployment that has yet to start still has to be subtracted, and
 * removing one only frees memory if its engine runs. GPUs aren't used up per model:
 * Oakestra reports the same vgpus no matter what runs on a node and will put several models on
 * one GPU. Memory is the real limit (on a GB10 the GPU shares it with the host), along with
 * --gpu-memory-utilization.
 */
export function capacity(node: Node, slots: readonly Slot[]): Capacity {
  let memoryFree = node.memory_mb;
  let memoryMax = node.memory_mb;
  for (const slot of slots) {
    const memory = slot.model?.memory_mb ?? 0;
    if (slot.kind === 'removing') {
      if (!RUNNING.has(slot.deployment.state)) continue;
      memoryFree += memory;
      memoryMax += memory;
    } else if (slot.kind === 'added' || NOT_RUNNING_YET.has(slot.deployment.state)) {
      memoryFree -= memory;
    }
  }
  return { memoryFree, memoryMax };
}

/** Why a node cannot take any model, or null when it can. */
export function nodeBlocker(node: BoardNode): string | null {
  if (node.unlisted) return 'Oakestra does not list this node right now.';
  if (!node.active) return 'This node is inactive.';
  if (!node.modelpack_csi) return 'No ModelPack CSI driver on this node.';
  return null;
}

/** The drains still in force on a node. */
export function drainsOn(node: Node, drains: readonly Drain[], now = Date.now()): Drain[] {
  return drains.filter((d) => sameNode(d, node) && d.until > now);
}

/** "14:05", the local time a drain ends. */
export const formatClock = (ms: number): string =>
  new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/**
 * Why this model cannot go on this node under the current plan, or null when it can. `drains` are
 * the node's own; the reference is what ties a drain to a model, since the model may have been
 * deleted and re-created since the earlier copy was removed.
 */
export function dropBlocker(
  node: BoardNode,
  model: Model,
  slots: readonly Slot[],
  drains: readonly Drain[] = [],
): string | null {
  const blocked = nodeBlocker(node);
  if (blocked) return blocked;
  const draining = drains.find((d) => d.reference === model.reference);
  if (draining) {
    return `${draining.model_name} may still be downloading here until ${formatClock(draining.until)}.`;
  }
  if (slots.some((slot) => slot.kind !== 'removing' && slot.model?.id === model.id)) {
    return `${model.name} is already on this node.`;
  }
  if (model.vgpus > node.vgpus) {
    return `Needs ${plural(model.vgpus, 'GPU')}, this node has ${node.vgpus === 0 ? 'none' : node.vgpus}.`;
  }
  const left = capacity(node, slots);
  if (model.memory_mb > left.memoryFree) {
    return `Needs ${formatMb(model.memory_mb)}, ${formatMb(left.memoryFree)} free.`;
  }
  return null;
}

/**
 * `live` while a model on the node is ready, since only ready deployments get traffic (a staged
 * removal still counts until applied). `planned` while one is starting or staged.
 */
export type Route = 'live' | 'planned';

export function routeOf(slots: readonly Slot[]): Route | null {
  if (slots.some((slot) => slot.kind !== 'added' && slot.deployment.state === 'ready')) return 'live';
  const coming = slots.some(
    (slot) => slot.kind === 'added' || (slot.kind === 'deployed' && isStarting(slot.deployment.state)),
  );
  return coming ? 'planned' : null;
}

/** Puts a model on a node. Dropping back a model that was planned for removal just keeps it. */
export function assign(plan: Plan, model: Model, node: Node, deployments: readonly Deployment[]): Plan {
  const existing = deployments.find((d) => d.model_id === model.id && sameNode(d, node));
  if (existing && plan.removed.includes(existing.id)) return restore(plan, existing.id);
  return {
    ...plan,
    added: [...plan.added, { modelId: model.id, cluster: node.cluster, node: node.name }],
  };
}

/** Takes a slot off its node: a planned one is dropped, a deployed one is marked for removal. */
export function unassign(plan: Plan, slot: Slot, node: Node): Plan {
  if (slot.kind === 'added') {
    return {
      ...plan,
      added: plan.added.filter((a) => !(a.modelId === slot.model.id && sameNode(a, node))),
    };
  }
  if (plan.removed.includes(slot.deployment.id)) return plan;
  return { ...plan, removed: [...plan.removed, slot.deployment.id] };
}

export const restore = (plan: Plan, deploymentId: string): Plan => ({
  ...plan,
  removed: plan.removed.filter((id) => id !== deploymentId),
});

/**
 * Drops plan entries that no longer refer to anything: a deployment that is gone, a model or node
 * that disappeared, or an assignment that became a real deployment in the meantime.
 */
export function prune(
  plan: Plan,
  deployments: readonly Deployment[],
  models: readonly Model[],
  nodes: readonly Node[],
): Plan {
  const removed = plan.removed.filter((id) => deployments.some((d) => d.id === id));
  const added = plan.added.filter(
    (a) =>
      models.some((model) => model.id === a.modelId) &&
      nodes.some((node) => sameNode(a, node)) &&
      !deployments.some((d) => d.model_id === a.modelId && d.cluster === a.cluster && d.node === a.node),
  );
  return removed.length === plan.removed.length && added.length === plan.added.length
    ? plan
    : { added, removed };
}

// modelcsi.PullInProgressMarker in the backend, which looks for it in a failed deployment's error to
// tell that the node went on downloading. `pull` alone would miss it: without a CSI status port the
// backend never sends one.
const PULL_IN_PROGRESS_MARKER = 'model pull still in progress';

/**
 * Deployments in this plan's removals whose node may keep downloading after the removal: the ones
 * the backend leaves a drain for. A download last seen finished leaves none.
 */
export function lingeringRemovals(plan: Plan, deployments: readonly Deployment[]): Deployment[] {
  return deployments.filter(
    (d) =>
      plan.removed.includes(d.id) &&
      d.pull?.state !== 'done' &&
      (d.phase === 'downloading' ||
        d.phase === 'sending' ||
        (d.state === 'failed' && d.error.includes(PULL_IN_PROGRESS_MARKER))),
  );
}
