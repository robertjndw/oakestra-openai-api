import {
  Button,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  focusRingClassName,
  plural,
  Progress,
  StatusBadge,
  StatusDot,
} from '@oakestra/ui';
import {
  BanIcon,
  BoxesIcon,
  CirclePlusIcon,
  LoaderCircleIcon,
  MinusIcon,
  NetworkIcon,
  PlusIcon,
  PowerOffIcon,
  RotateCwIcon,
  TriangleAlertIcon,
  Undo2Icon,
  XIcon,
} from 'lucide-react';
import { createContext, useContext, useState, type DragEvent } from 'react';

import { useClearDrain, useRetryDeployment } from '../api';
import { DeploymentBadge, formatMb, PHASE_LABELS, pullHint } from '../lib';
import {
  capacity,
  dropBlocker,
  formatClock,
  nodeBlocker,
  nodeKey,
  type BoardNode,
  type Route,
  type Slot,
} from '../placement-plan';
import type { Deployment, Drain, Model, Node } from '../types';
import { Hint } from './Canvas';

/** What is being dragged: a model from the palette, or one already sitting on a node. */
export interface Drag {
  model: Model;
  from?: { node: Node; slot: Slot };
}

/** Everything the cards on the canvas need, shared through context so the layout only places boxes. */
export interface Board {
  admin: boolean;
  models: readonly Model[];
  drag: Drag | null;
  slotsOn: (node: Node) => Slot[];
  drainsOn: (node: Node) => Drain[];
  onDrop: (node: Node) => void;
  /** The keyboard and menu path to the same result as dropping a palette model on `node`. */
  onPlace: (node: Node, model: Model) => void;
  onDragSlot: (node: Node, slot: Slot) => void;
  onDragEnd: () => void;
  onUnassign: (node: Node, slot: Slot) => void;
  onRestore: (deployment: Deployment) => void;
}

export const BoardContext = createContext<Board | null>(null);

function useBoard(): Board {
  const board = useContext(BoardContext);
  if (!board) throw new Error('placement cards must render inside BoardContext');
  return board;
}

// Sticky-note hues. A model keeps its color everywhere it shows up, which makes it easy to spot
// where each one runs when the canvas is zoomed out.
const HUES = [212, 152, 32, 282, 352, 182, 52, 322];

function modelColor(modelId: string): string {
  let hash = 0;
  for (const char of modelId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return `hsl(${HUES[hash % HUES.length]} 70% 50%)`;
}

/** The model's color as a small square; a deployment whose model was deleted gets a grey one. */
export function Swatch({ modelId, className = 'oakai:size-2.5' }: { modelId?: string; className?: string }) {
  return (
    <span
      aria-hidden
      className={`oakai:shrink-0 oakai:rounded-sm ${modelId ? '' : 'oakai:bg-muted-foreground/40'} ${className}`}
      style={modelId ? { backgroundColor: modelColor(modelId) } : undefined}
    />
  );
}

/** "16 GB · 1 GPU", the figures that decide where a model fits. */
export const formatResources = (model: Model) =>
  `${formatMb(model.memory_mb)} · ${model.vgpus > 0 ? `${model.vgpus} GPU` : 'no GPU'}`;

/** Handlers that make an element a drop target while `accepts` holds. */
export function useDropTarget(accepts: boolean, onDrop: () => void) {
  const [over, setOver] = useState(false);
  return {
    over: over && accepts,
    handlers: {
      onDragOver: (event: DragEvent) => {
        if (!accepts) return;
        // Without this the browser refuses the drop.
        event.preventDefault();
        setOver(true);
      },
      onDragLeave: (event: DragEvent) => {
        // Moving onto a child also fires dragleave; only a real exit clears the highlight.
        if (!event.currentTarget.contains(event.relatedTarget as globalThis.Node | null)) {
          setOver(false);
        }
      },
      onDrop: (event: DragEvent) => {
        setOver(false);
        if (!accepts) return;
        event.preventDefault();
        onDrop();
      },
    },
  };
}

export function dragProps(enabled: boolean, label: string, onStart: () => void, onEnd: () => void) {
  if (!enabled) return {};
  return {
    draggable: true,
    onDragStart: (event: DragEvent) => {
      // Firefox only starts a drag once some data is set.
      event.dataTransfer?.setData('text/plain', label);
      onStart();
    },
    onDragEnd: onEnd,
  };
}

// The canvas gives every card a fixed box, so the layout has to know a card's height without
// measuring it. These mirror the classes in WorkerCard and SlotChip: keep them in step when the
// markup changes.
//
// Card: 1px border top and bottom, p-3, rows separated by gap-3:
//   2 (border) + 24 (padding) + 36 (header, h-9) + 12 + 28 (meters or notice, h-7) + 12 = 114
// The slot area is one h-9 row per slot with space-y-1.5 between them, or a single h-9
// placeholder when the node is empty, so it is max(n, 1) * 36 + (max(n, 1) - 1) * 6.
// Folding the missing last gap into the base gives 114 - 6 + max(n, 1) * 42.
// Drag feedback is an absolutely positioned overlay, so a drag never changes a card's height.
const CARD_WIDTH = 300;
const CARD_BASE_HEIGHT = 108;
const SLOT_HEIGHT = 42;
// Each drain note is one h-7 row below the slots, after a gap-3: 28 + 12.
const DRAIN_HEIGHT = 40;
const cardHeight = (slots: number, drains = 0) =>
  CARD_BASE_HEIGHT + Math.max(slots, 1) * SLOT_HEIGHT + drains * DRAIN_HEIGHT;

export const GRAB = 'oakai:cursor-grab oakai:active:cursor-grabbing';

const slotKey = (slot: Slot) => (slot.kind === 'added' ? `new-${slot.model.id}` : slot.deployment.id);

/** No bar without `used`. The GPU meter leaves it out since models share the GPU. */
function Meter({ label, value, used }: { label: string; value: string; used?: number }) {
  return (
    <div className="oakai:flex oakai:min-w-0 oakai:flex-col oakai:gap-1.5">
      <div className="oakai:flex oakai:items-baseline oakai:justify-between oakai:gap-2 oakai:text-xs oakai:leading-4">
        <span className="oakai:text-muted-foreground">{label}</span>
        <span className="oakai:truncate oakai:font-medium oakai:tabular-nums">{value}</span>
      </div>
      {used === undefined ? null : (
        <Progress value={Math.min(Math.max(used, 0), 1) * 100} aria-label={`${label} in use`} />
      )}
    </div>
  );
}

/** A plus or minus pill for a staged change; the canvas and the apply bar size it apart. */
export function DiffBadge({
  added,
  className,
  children,
}: {
  added: boolean;
  className: string;
  children: React.ReactNode;
}) {
  const Icon = added ? PlusIcon : MinusIcon;
  return (
    <span
      className={`oakai:inline-flex oakai:items-center oakai:gap-0.5 oakai:px-1.5 oakai:text-xs ${
        added ? 'oakai:bg-success/12 oakai:text-success' : 'oakai:bg-destructive/10 oakai:text-destructive'
      } ${className}`}
    >
      <Icon aria-hidden className="oakai:size-3" />
      {children}
    </span>
  );
}

/**
 * A slot is narrow, so the badge says the phase in one word and the tooltip carries the full
 * phase and any error. It may shrink and clip, so a long label never pushes the slot's buttons
 * out of the card.
 */
function DeployedBadge({ deployment }: { deployment: Deployment }) {
  const badge = (
    <span className="oakai:flex oakai:min-w-0 oakai:overflow-hidden">
      <DeploymentBadge deployment={deployment} short />
    </span>
  );
  const pull = pullHint(deployment);
  // A running download reads as part of the phase; a failed deployment's background one is a
  // note after the error.
  const hint =
    deployment.state === 'failed'
      ? [deployment.error.replace(/\.$/, ''), pull].filter(Boolean).join('. ')
      : [deployment.phase ? PHASE_LABELS[deployment.phase] : '', pull, deployment.error]
          .filter(Boolean)
          .join(': ');
  if (!hint) return badge;
  // A title attribute never reaches keyboard and touch users, so the hint gets a focusable
  // trigger. Transient states can carry an error too (a problem the loop is retrying).
  return (
    <Hint label={hint}>
      <button
        type="button"
        className={cn('oakai:flex oakai:min-w-0 oakai:cursor-help oakai:rounded-sm', focusRingClassName)}
      >
        {badge}
      </button>
    </Hint>
  );
}

function SlotChip({ node, slot }: { node: Node; slot: Slot }) {
  const board = useBoard();
  const retry = useRetryDeployment();
  const name = slot.kind === 'added' ? slot.model.name : slot.deployment.model_name;
  const removing = slot.kind === 'removing';
  const deployed = slot.kind === 'deployed' ? slot.deployment : null;
  // The loop is already tearing it down; moving or removing it again would only confuse the plan.
  const stopping = deployed?.state === 'deleting';
  // A deployment whose model was deleted cannot be moved, only removed.
  const movable = board.admin && !removing && !stopping && slot.model !== undefined;
  const from = board.drag?.from;
  const lifted =
    from !== undefined &&
    nodeKey(from.node) === nodeKey(node) &&
    slotKey(from.slot) === slotKey(slot);

  const surface =
    slot.kind === 'added'
      ? 'oakai:border-dashed oakai:border-success/50 oakai:bg-success/5'
      : removing
        ? 'oakai:border-dashed oakai:border-destructive/40 oakai:bg-destructive/5'
        : 'oakai:bg-background';
  return (
    <li
      className={`oakai:flex oakai:h-9 oakai:items-center oakai:gap-2 oakai:rounded-md oakai:border oakai:pr-1 oakai:pl-2.5 oakai:transition-opacity ${surface} ${
        lifted ? 'oakai:opacity-40' : ''
      } ${movable ? GRAB : ''}`}
      {...dragProps(movable, name, () => board.onDragSlot(node, slot), board.onDragEnd)}
    >
      <Swatch modelId={slot.model?.id} className={`oakai:size-2.5 ${removing ? 'oakai:opacity-50' : ''}`} />
      {/* min-w-16 keeps the name readable when a badge is long; the badge gives way instead. */}
      <span
        className={`oakai:min-w-16 oakai:flex-1 oakai:truncate oakai:text-sm oakai:font-medium ${
          removing ? 'oakai:text-muted-foreground oakai:line-through' : ''
        }`}
      >
        {name}
      </span>
      {slot.kind !== 'deployed' ? (
        // How a staged slot differs from what runs today.
        <DiffBadge
          added={slot.kind === 'added'}
          className="oakai:shrink-0 oakai:rounded-sm oakai:leading-5 oakai:font-medium"
        >
          {slot.kind === 'added' ? 'New' : 'To remove'}
        </DiffBadge>
      ) : deployed ? (
        <DeployedBadge deployment={deployed} />
      ) : null}
      {board.admin && !stopping ? (
        <span className="oakai:flex oakai:shrink-0 oakai:items-center">
          {deployed?.state === 'failed' ? (
            <Hint label="Retry">
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={`Retry ${name}`}
                disabled={retry.isPending}
                onClick={() => retry.mutate(deployed)}
              >
                <RotateCwIcon aria-hidden />
              </Button>
            </Hint>
          ) : null}
          {slot.kind === 'removing' ? (
            <Hint label="Keep it on this node">
              <Button size="xs" variant="ghost" onClick={() => board.onRestore(slot.deployment)}>
                <Undo2Icon aria-hidden />
                Keep
              </Button>
            </Hint>
          ) : (
            <Hint label={slot.kind === 'added' ? 'Discard this placement' : 'Take off this node'}>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={`Take ${name} off this node`}
                onClick={() => board.onUnassign(node, slot)}
              >
                <XIcon aria-hidden />
              </Button>
            </Hint>
          )}
        </span>
      ) : null}
    </li>
  );
}

/** Same result as dragging from the palette, for keyboard users. */
function AddModelMenu({
  node,
  slots,
  drains,
}: {
  node: Node;
  slots: readonly Slot[];
  drains: readonly Drain[];
}) {
  const board = useBoard();
  return (
    <DropdownMenu>
      <Hint label="Add a model">
        <DropdownMenuTrigger asChild>
          <Button size="icon-sm" variant="ghost" aria-label={`Add a model to ${node.name}`} className="oakai:-mr-1.5">
            <PlusIcon aria-hidden />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent align="end" className="oakai:w-64">
        <DropdownMenuLabel className="oakai:truncate">Place on {node.name}</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {board.models.length === 0 ? (
          <DropdownMenuItem disabled>No models yet</DropdownMenuItem>
        ) : (
          board.models.map((model) => {
            const refusal = dropBlocker(node, model, slots, drains);
            return (
              <DropdownMenuItem
                key={model.id}
                disabled={refusal !== null}
                onSelect={() => board.onPlace(node, model)}
                className="oakai:items-start"
              >
                <Swatch modelId={model.id} className="oakai:mt-1.5 oakai:size-2.5" />
                <span className="oakai:min-w-0">
                  <span className="oakai:block oakai:truncate">{model.name}</span>
                  <span className="oakai:block oakai:text-xs oakai:text-muted-foreground">
                    {refusal ?? formatResources(model)}
                  </span>
                </span>
              </DropdownMenuItem>
            );
          })
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Takes the meters' row on a node that cannot run models, so the reason is never cut short. */
function BlockedNotice({ node, reason }: { node: BoardNode; reason: string }) {
  const Icon = node.active || node.unlisted ? TriangleAlertIcon : PowerOffIcon;
  return (
    <p className="oakai:flex oakai:h-7 oakai:items-center oakai:gap-2 oakai:rounded-md oakai:bg-muted oakai:px-2.5 oakai:text-xs oakai:leading-3.5 oakai:text-muted-foreground">
      <Icon aria-hidden className={`oakai:size-4 oakai:shrink-0 ${node.active ? 'oakai:text-warning' : 'oakai:text-muted-foreground'}`} />
      <span className="oakai:line-clamp-2">{reason}</span>
    </p>
  );
}

/**
 * A model the node may still be downloading although its deployment is gone. The addon cannot
 * stop a download already under way and often cannot see one either, so it keeps the model off
 * this node until the drain ends. An admin who knows the node is done says so here.
 */
function DrainNotice({ drain }: { drain: Drain }) {
  const board = useBoard();
  const clear = useClearDrain();
  return (
    <p className="oakai:flex oakai:h-7 oakai:items-center oakai:gap-2 oakai:rounded-md oakai:bg-warning/10 oakai:pr-1 oakai:pl-2.5 oakai:text-xs oakai:leading-3.5 oakai:text-muted-foreground">
      <LoaderCircleIcon aria-hidden className="oakai:size-4 oakai:shrink-0 oakai:animate-spin oakai:text-warning" />
      <span className="oakai:line-clamp-2 oakai:flex-1">
        {drain.model_name} may still be downloading here until {formatClock(drain.until)}
      </span>
      {board.admin ? (
        <Hint label="The node is done with it: let this model go back on this node">
          <Button
            size="xs"
            variant="ghost"
            className="oakai:shrink-0"
            aria-label={`Clear the ${drain.model_name} download on this node`}
            disabled={clear.isPending}
            onClick={() => clear.mutate(drain)}
          >
            Clear
          </Button>
        </Hint>
      ) : null}
    </p>
  );
}

export function WorkerCard({ node }: { node: BoardNode }) {
  const board = useBoard();
  const { drag } = board;
  const slots = board.slotsOn(node);
  const drains = board.drainsOn(node);
  const left = capacity(node, slots);
  const blocked = nodeBlocker(node);
  // Dragging a model within its own node changes nothing, so the node is not a target then.
  const home = drag?.from?.node === node;
  const dragging = drag !== null && !home;
  const refusal = dragging ? dropBlocker(node, drag.model, slots, drains) : null;
  const accepts = dragging && refusal === null;
  const target = useDropTarget(accepts, () => board.onDrop(node));

  const frame = blocked
    ? `oakai:bg-muted/40 ${dragging ? 'oakai:opacity-60' : ''}`
    : accepts
      ? target.over
        ? 'oakai:border-primary oakai:bg-card oakai:shadow-xs oakai:ring-2 oakai:ring-primary/30'
        : 'oakai:border-primary/50 oakai:bg-card oakai:shadow-xs'
      : 'oakai:bg-card oakai:shadow-xs';

  return (
    <div
      data-testid={`node-${node.name}`}
      className={`oakai:relative oakai:flex oakai:h-full oakai:flex-col oakai:gap-3 oakai:rounded-lg oakai:border oakai:p-3 oakai:transition-[box-shadow,border-color,opacity] ${frame}`}
      {...target.handlers}
    >
      <div className="oakai:flex oakai:h-9 oakai:items-center oakai:gap-2.5">
        <StatusDot tone={!node.active ? 'neutral' : blocked ? 'warning' : 'success'} />
        <div className="oakai:min-w-0 oakai:flex-1">
          <h3 className="oakai:truncate oakai:text-sm oakai:leading-5 oakai:font-semibold">{node.name}</h3>
          {node.unlisted ? null : (
            <p className="oakai:truncate oakai:text-xs oakai:leading-4 oakai:text-muted-foreground oakai:tabular-nums">
              {node.vcpus} vCPU · {node.architecture} · {node.ip}
            </p>
          )}
        </div>
        {blocked ? (
          <StatusBadge tone={node.active ? 'warning' : 'neutral'} dot={false}>
            {node.unlisted ? 'Not listed' : node.active ? 'Unavailable' : 'Inactive'}
          </StatusBadge>
        ) : board.admin ? (
          <AddModelMenu node={node} slots={slots} drains={drains} />
        ) : null}
      </div>
      {blocked ? (
        <BlockedNotice node={node} reason={blocked} />
      ) : (
        <div className="oakai:grid oakai:h-7 oakai:grid-cols-2 oakai:gap-x-4">
          <Meter
            label="Memory"
            value={`${formatMb(left.memoryFree)} free`}
            used={left.memoryMax > 0 ? 1 - left.memoryFree / left.memoryMax : 0}
          />
          <Meter label="GPU" value={node.vgpus > 0 ? `${plural(node.vgpus, 'GPU')}, shared` : 'None'} />
        </div>
      )}
      {slots.length > 0 ? (
        <ul className="oakai:space-y-1.5">
          {slots.map((slot) => (
            <SlotChip key={slotKey(slot)} node={node} slot={slot} />
          ))}
        </ul>
      ) : (
        <p className="oakai:flex oakai:h-9 oakai:items-center oakai:justify-center oakai:rounded-md oakai:bg-muted/50 oakai:text-xs oakai:text-muted-foreground">
          No models on this node
        </p>
      )}
      {drains.map((drain) => (
        <DrainNotice key={drain.reference} drain={drain} />
      ))}
      {dragging && !blocked ? (
        // Sits over everything below the header (top-[54px] is half way through the gap under
        // the h-9 header), so the node stays identifiable and the card keeps its height. A
        // blocked node already says why in its notice and gets no second copy here.
        <div
          className={`oakai:pointer-events-none oakai:absolute oakai:inset-x-1.5 oakai:top-[54px] oakai:bottom-1.5 oakai:flex oakai:items-center oakai:justify-center oakai:gap-2 oakai:rounded-lg oakai:px-4 oakai:text-center oakai:backdrop-blur-[1px] oakai:transition-colors ${
            accepts
              ? target.over
                ? 'oakai:border-2 oakai:border-primary oakai:bg-card/90 oakai:text-primary'
                : 'oakai:border-2 oakai:border-dashed oakai:border-primary/50 oakai:bg-card/85 oakai:text-primary'
              : 'oakai:border oakai:border-dashed oakai:bg-muted/90 oakai:text-muted-foreground'
          }`}
        >
          {accepts ? (
            <>
              <CirclePlusIcon aria-hidden className="oakai:size-4 oakai:shrink-0" />
              <span className="oakai:min-w-0 oakai:truncate oakai:text-sm oakai:font-medium">
                Drop to place {drag.model.name}
              </span>
            </>
          ) : (
            <>
              <BanIcon aria-hidden className="oakai:size-4 oakai:shrink-0" />
              <span className="oakai:line-clamp-3 oakai:text-xs oakai:leading-4">{refusal}</span>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

export function ClusterFrame({ name, workers }: { name: string; workers: number }) {
  return (
    <section
      aria-label={`Cluster ${name}`}
      // Empty space inside a frame pans the canvas like the background does.
      data-canvas-surface
      className="oakai:h-full oakai:rounded-lg oakai:border oakai:bg-background/70 oakai:px-5 oakai:pt-4"
    >
      {/* Click-through, so grabbing the title pans like the rest of the frame. */}
      <header className="oakai:pointer-events-none oakai:flex oakai:h-6 oakai:items-center oakai:justify-between oakai:gap-2">
        {/* Routes pass through the header into the first row, so the name stops before the
            first card's center and the count goes on the right. */}
        <span className="oakai:flex oakai:min-w-0 oakai:items-center oakai:gap-2" style={{ maxWidth: CARD_WIDTH / 2 - 12 }}>
          <BoxesIcon aria-hidden className="oakai:size-4 oakai:shrink-0 oakai:text-muted-foreground" />
          <h2 className="oakai:truncate oakai:text-sm oakai:font-semibold" title={name}>
            {name}
          </h2>
        </span>
        <span className="oakai:shrink-0 oakai:rounded-full oakai:bg-muted oakai:px-2 oakai:text-xs oakai:leading-5 oakai:text-muted-foreground oakai:tabular-nums">
          {plural(workers, 'node')}
        </span>
      </header>
    </section>
  );
}

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

type BoardItem =
  | (Box & { kind: 'cluster'; name: string; workers: number })
  | (Box & { kind: 'worker'; node: BoardNode; row: number; gutterX: number });

export type WorkerItem = Extract<BoardItem, { kind: 'worker' }>;

const FRAME_PADDING = 20;
// 1px border + pt-4 + the h-6 title, then 16px before the first row of cards.
const FRAME_HEADER = 57;
const GAP = 20;
const FRAME_GAP = 56;

// Fixed box like the worker cards; GatewayCard fills it with h-full.
const GATEWAY_WIDTH = 320;
const GATEWAY_HEIGHT = 96;
// Routes fan out half way down this gap, so it needs room for a rounded corner on each side.
const GATEWAY_GAP = 72;

/**
 * Lays the gateway out centered on top and the clusters side by side below it as frames with
 * their workers in a grid, in canvas coordinates. Depends on the data only, so a card grows in
 * place when a model lands on it.
 */
export function layoutBoard(
  nodes: readonly BoardNode[],
  slotCount: (node: Node) => number,
  drainCount: (node: Node) => number = () => 0,
): { items: BoardItem[]; gateway: Box; width: number; height: number } {
  const clusters = new Map<string, BoardNode[]>();
  for (const node of nodes) clusters.set(node.cluster, [...(clusters.get(node.cluster) ?? []), node]);

  const top = GATEWAY_HEIGHT + GATEWAY_GAP;
  const items: BoardItem[] = [];
  let x = 0;
  let tallest = 0;
  for (const [cluster, workers] of [...clusters].sort(([a], [b]) => a.localeCompare(b))) {
    const columns = workers.length <= 1 ? 1 : workers.length <= 4 ? 2 : 3;
    const cards: BoardItem[] = [];
    let y = top + FRAME_HEADER;
    for (let start = 0; start < workers.length; start += columns) {
      const row = workers.slice(start, start + columns);
      row.forEach((node, column) => {
        const cardX = x + FRAME_PADDING + column * (CARD_WIDTH + GAP);
        cards.push({
          kind: 'worker',
          node,
          x: cardX,
          y,
          width: CARD_WIDTH,
          height: cardHeight(slotCount(node), drainCount(node)),
          row: start / columns,
          // The strip left of a card is free in every row (frame padding or the gap between
          // columns), so a route to a lower row drops down there without crossing a card.
          gutterX: cardX - (column === 0 ? FRAME_PADDING : GAP) / 2,
        });
      });
      y += Math.max(...row.map((node) => cardHeight(slotCount(node), drainCount(node)))) + GAP;
    }
    const width = 2 * FRAME_PADDING + columns * CARD_WIDTH + (columns - 1) * GAP;
    const height = y - GAP + FRAME_PADDING - top;
    items.push({ kind: 'cluster', name: cluster, workers: workers.length, x, y: top, width, height });
    items.push(...cards);
    tallest = Math.max(tallest, height);
    x += width + FRAME_GAP;
  }
  const clustersWidth = Math.max(x - FRAME_GAP, 0);
  const width = Math.max(clustersWidth, GATEWAY_WIDTH);
  // Center the narrower of the two.
  const shift = (width - clustersWidth) / 2;
  if (shift > 0) {
    for (const item of items) {
      item.x += shift;
      if (item.kind === 'worker') item.gutterX += shift;
    }
  }
  const gateway = { x: (width - GATEWAY_WIDTH) / 2, y: 0, width: GATEWAY_WIDTH, height: GATEWAY_HEIGHT };
  return { items, gateway, width, height: top + tallest };
}

type Point = readonly [number, number];

/** A polyline through `points` with its corners rounded, as an SVG path. */
function roundedPath(points: readonly Point[], radius: number): string {
  // Straight runs through a point and zero-length legs would give degenerate corners.
  const pts = points.filter((p, i) => {
    const prev = points[i - 1];
    if (prev && prev[0] === p[0] && prev[1] === p[1]) return false;
    const next = points[i + 1];
    if (!prev || !next) return true;
    return (p[0] - prev[0]) * (next[1] - p[1]) !== (p[1] - prev[1]) * (next[0] - p[0]);
  });
  const at = (i: number) => pts[i] as Point;
  let d = `M${at(0)[0]} ${at(0)[1]}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const [px, py] = at(i - 1);
    const [cx, cy] = at(i);
    const [nx, ny] = at(i + 1);
    const into = Math.hypot(cx - px, cy - py);
    const out = Math.hypot(nx - cx, ny - cy);
    // An inner leg is shared by two corners, so each may only take half of it.
    const r = Math.min(radius, i === 1 ? into : into / 2, i === pts.length - 2 ? out : out / 2);
    const ax = cx - ((cx - px) / into) * r;
    const ay = cy - ((cy - py) / into) * r;
    const bx = cx + ((nx - cx) / out) * r;
    const by = cy + ((ny - cy) / out) * r;
    d += ` L${ax} ${ay} Q${cx} ${cy} ${bx} ${by}`;
  }
  const [lx, ly] = at(pts.length - 1);
  return `${d} L${lx} ${ly}`;
}

/** Where a route meets a worker card: the middle of its top edge. */
const portOf = (card: WorkerItem): Point => [card.x + card.width / 2, card.y];

/**
 * Gateway down to the shared run, then into the top of the card. First-row cards are reached
 * straight from the run. Lower rows have cards above them, so their route goes down the gutter
 * left of the column and turns in through the gap above the row.
 */
function routePath(gateway: Box, card: WorkerItem): string {
  const start: Point = [gateway.x + gateway.width / 2, gateway.y + gateway.height];
  const run = start[1] + GATEWAY_GAP / 2;
  const port = portOf(card);
  const branch = card.y - GAP / 2;
  const points: Point[] =
    card.row === 0
      ? [start, [start[0], run], [port[0], run], port]
      : [start, [start[0], run], [card.gutterX, run], [card.gutterX, branch], [port[0], branch], port];
  return roundedPath(points, 12);
}

/**
 * Lines from the gateway to every node it routes to. Each kind of line is a single path: all
 * routes start at the gateway, so dashes stay in phase where routes overlap.
 */
export function RouteLines({
  gateway,
  routes,
  width,
  height,
}: {
  gateway: Box;
  routes: readonly { card: WorkerItem; route: Route }[];
  width: number;
  height: number;
}) {
  if (routes.length === 0) return null;
  const live = routes.filter((r) => r.route === 'live');
  const planned = routes.filter((r) => r.route === 'planned');
  const path = (list: typeof routes) => list.map((r) => routePath(gateway, r.card)).join(' ');
  const origin: Point = [gateway.x + gateway.width / 2, gateway.y + gateway.height];
  return (
    <svg
      aria-hidden
      data-testid="routes"
      width={width}
      height={height}
      className="oakai:pointer-events-none oakai:absolute oakai:top-0 oakai:left-0 oakai:overflow-visible"
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {planned.length > 0 ? (
        <path
          d={path(planned)}
          className="oakai:stroke-muted-foreground/45"
          strokeWidth={1.5}
          strokeDasharray="5 5"
        />
      ) : null}
      {live.length > 0 ? (
        // Same green as the ready badge.
        <g className="oakai:text-success">
          <path d={path(live)} stroke="currentColor" strokeOpacity={0.5} strokeWidth={2} />
          <path
            d={path(live)}
            stroke="currentColor"
            strokeWidth={3}
            strokeDasharray="1 23"
            className="oakai:route-flow"
          />
        </g>
      ) : null}
      {routes.map(({ card, route }) => {
        const [cx, cy] = portOf(card);
        return (
          <circle
            key={nodeKey(card.node)}
            cx={cx}
            cy={cy}
            r={4}
            strokeWidth={2}
            className={`oakai:fill-card ${route === 'live' ? 'oakai:stroke-success' : 'oakai:stroke-muted-foreground/60'}`}
          />
        );
      })}
      <circle
        cx={origin[0]}
        cy={origin[1]}
        r={4.5}
        strokeWidth={2}
        className={`oakai:fill-card ${live.length > 0 ? 'oakai:stroke-success' : 'oakai:stroke-muted-foreground/60'}`}
      />
    </svg>
  );
}

/** A sample of each kind of line, for the gateway's legend. */
function LineSample({ live }: { live: boolean }) {
  return (
    <svg aria-hidden width="18" height="6" className="oakai:shrink-0 oakai:overflow-visible">
      <line
        x1="1"
        y1="3"
        x2="17"
        y2="3"
        strokeLinecap="round"
        strokeWidth={live ? 2 : 1.5}
        strokeDasharray={live ? undefined : '3 3'}
        className={live ? 'oakai:stroke-success' : 'oakai:stroke-muted-foreground/60'}
      />
    </svg>
  );
}

/** The public API, where requests come in before the gateway picks a node. */
export function GatewayCard({ endpoint, live, planned }: { endpoint: string; live: number; planned: number }) {
  return (
    <section
      aria-label="API gateway"
      data-testid="gateway"
      className="oakai:flex oakai:h-full oakai:flex-col oakai:overflow-hidden oakai:rounded-lg oakai:border oakai:bg-card oakai:shadow-xs"
    >
      <div className="oakai:flex oakai:flex-1 oakai:items-center oakai:gap-3 oakai:px-3">
        <span
          aria-hidden
          className="oakai:flex oakai:size-9 oakai:shrink-0 oakai:items-center oakai:justify-center oakai:rounded-lg oakai:border oakai:text-muted-foreground"
        >
          <NetworkIcon className="oakai:size-4" />
        </span>
        <div className="oakai:min-w-0 oakai:flex-1">
          <h2 className="oakai:truncate oakai:text-sm oakai:leading-5 oakai:font-semibold">OakAI</h2>
          <p className="oakai:truncate oakai:font-mono oakai:text-xs oakai:text-muted-foreground" title={endpoint}>
            {endpoint}
          </p>
        </div>
        <StatusBadge tone={live > 0 ? 'success' : 'neutral'} pulse={live === 0 && planned > 0}>
          {live === 0 ? 'No routes' : plural(live, 'route')}
        </StatusBadge>
      </div>
      <div className="oakai:flex oakai:h-8 oakai:items-center oakai:justify-center oakai:gap-4 oakai:border-t oakai:bg-muted/40 oakai:px-3 oakai:text-xs oakai:text-muted-foreground">
        <span className="oakai:flex oakai:items-center oakai:gap-1.5">
          <LineSample live />
          Serving
        </span>
        <span className="oakai:flex oakai:items-center oakai:gap-1.5">
          <LineSample live={false} />
          Starting or staged
        </span>
      </div>
    </section>
  );
}
