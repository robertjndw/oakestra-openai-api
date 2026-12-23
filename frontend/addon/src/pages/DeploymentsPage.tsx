import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  EmptyState,
  Page,
  plural,
  QueryErrorAlert,
  sectionTitleClassName,
  Skeleton,
  TooltipProvider,
  UnsavedChangesGuard,
} from '@oakestra/ui';
import {
  ArrowDownToLineIcon,
  CheckIcon,
  GripVerticalIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  ServerIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';

import {
  useCreateDeployment,
  useDeleteDeployment,
  useDeployments,
  useIsAdmin,
  useModels,
  useNodes,
  usePublicUrl,
} from '../api';
import { baseUrl } from '../lib';
import {
  assign,
  drainsOn,
  EMPTY_PLAN,
  lingeringRemovals,
  nodeKey,
  planSize,
  prune,
  restore,
  routeOf,
  slotsOn,
  unassign,
  unlistedNodes,
  type BoardNode,
  type Plan,
} from '../placement-plan';
import type { Deployment, Drain, Model, Node } from '../types';
import { Canvas, Hint } from './Canvas';
import {
  BoardContext,
  ClusterFrame,
  DiffBadge,
  dragProps,
  formatResources,
  GatewayCard,
  GRAB,
  layoutBoard,
  RouteLines,
  Swatch,
  useDropTarget,
  WorkerCard,
  type Board,
  type Box,
  type Drag,
} from './placement-canvas';

// Width of the palette plus its margin, kept clear when the canvas fits its content.
// ApplyBar repeats it as 18rem in its classes.
const PALETTE_INSET = 288;

// Tailwind's lg. Below it the open palette covers most of the canvas, so it starts collapsed there
// and the apply bar moves below its header (max-lg:top-20).
const NARROW_BELOW = 1024;

// Floats over the canvas, so the hairline and the card surface have to set it apart: the
// dashboard keeps shadows at xs.
const FLOATING = 'oakai:rounded-lg oakai:border oakai:bg-card oakai:shadow-xs';

/** The floating box with every model; its cards are what gets dragged onto the canvas. */
function ModelPalette({
  models,
  placed,
  admin,
  drag,
  collapsed,
  onToggle,
  onDragModel,
  onDragEnd,
  onDropBack,
}: {
  models: readonly Model[];
  placed: (model: Model) => number;
  admin: boolean;
  drag: Drag | null;
  collapsed: boolean;
  onToggle: () => void;
  onDragModel: (model: Model) => void;
  onDragEnd: () => void;
  onDropBack: () => void;
}) {
  // Dragging a model off a node and back onto the palette takes it off that node.
  const returning = drag?.from !== undefined;
  const target = useDropTarget(returning, onDropBack);
  return (
    <aside
      aria-label="Models"
      className={`${FLOATING} oakai:flex oakai:max-h-[min(28rem,60vh)] ${collapsed ? '' : 'oakai:w-64'} oakai:flex-col oakai:transition-[border-color,box-shadow] ${
        target.over ? 'oakai:border-primary oakai:ring-2 oakai:ring-primary/30' : returning ? 'oakai:border-primary/50' : ''
      }`}
      {...target.handlers}
    >
      <header className={`oakai:px-4 oakai:py-3 ${collapsed ? '' : 'oakai:border-b'}`}>
        <div className="oakai:flex oakai:items-center oakai:gap-2">
          <h2 className={sectionTitleClassName}>Models</h2>
          <Badge variant="secondary" className="oakai:tabular-nums">
            {models.length}
          </Badge>
          <Hint label={collapsed ? 'Show models' : 'Hide models'}>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Model list"
              aria-expanded={!collapsed}
              className="oakai:-mr-1.5 oakai:ml-auto"
              onClick={onToggle}
            >
              {collapsed ? <PanelLeftOpenIcon aria-hidden /> : <PanelLeftCloseIcon aria-hidden />}
            </Button>
          </Hint>
        </div>
        {collapsed ? null : (
          <p className="oakai:mt-0.5 oakai:text-xs oakai:text-muted-foreground">
            {admin ? 'Drag a model onto a node, or use + on a node.' : 'Models that can be placed.'}
          </p>
        )}
      </header>
      {collapsed ? null : models.length === 0 ? (
        <p className="oakai:p-4 oakai:text-sm oakai:text-muted-foreground">No models yet. Add one on the Models page.</p>
      ) : (
        <div className="oakai:relative oakai:flex oakai:min-h-0 oakai:flex-col">
          {/* Marked so the canvas leaves the wheel to this list instead of panning underneath. */}
          <ul data-canvas-scroll className="oakai:min-h-0 oakai:space-y-1.5 oakai:overflow-y-auto oakai:p-2">
            {models.map((model) => {
              const count = placed(model);
              const lifted = drag !== null && drag.from === undefined && drag.model.id === model.id;
              return (
                <li
                  key={model.id}
                  data-testid={`model-${model.name}`}
                  className={`oakai:flex oakai:items-center oakai:gap-2.5 oakai:rounded-md oakai:border oakai:bg-background oakai:py-2 oakai:pr-2.5 oakai:transition-[border-color,opacity] ${
                    admin ? `oakai:pl-2 ${GRAB} oakai:hover:border-foreground/20` : 'oakai:pl-3'
                  } ${lifted ? 'oakai:opacity-40' : ''}`}
                  {...dragProps(admin, model.name, () => onDragModel(model), onDragEnd)}
                >
                  {admin ? (
                    <GripVerticalIcon aria-hidden className="oakai:-mx-0.5 oakai:size-4 oakai:shrink-0 oakai:text-muted-foreground" />
                  ) : null}
                  <Swatch modelId={model.id} className="oakai:size-3" />
                  <div className="oakai:min-w-0 oakai:flex-1">
                    <div className="oakai:truncate oakai:text-sm oakai:leading-5 oakai:font-medium">{model.name}</div>
                    <div className="oakai:truncate oakai:font-mono oakai:text-xs oakai:text-muted-foreground">
                      {formatResources(model)}
                    </div>
                  </div>
                  <Badge
                    variant={count > 0 ? 'secondary' : 'outline'}
                    className={`oakai:gap-1 oakai:tabular-nums ${count > 0 ? '' : 'oakai:text-muted-foreground'}`}
                    title={`On ${plural(count, 'node')}`}
                  >
                    <ServerIcon aria-hidden />
                    {count}
                    <span className="oakai:sr-only">{count === 1 ? ' node' : ' nodes'}</span>
                  </Badge>
                </li>
              );
            })}
          </ul>
          {returning ? (
            <div
              className={`oakai:pointer-events-none oakai:absolute oakai:inset-2 oakai:flex oakai:items-center oakai:justify-center oakai:gap-2 oakai:rounded-lg oakai:border-2 oakai:px-3 oakai:text-center oakai:text-sm oakai:font-medium oakai:text-primary oakai:backdrop-blur-[1px] oakai:transition-colors ${
                target.over ? 'oakai:border-primary oakai:bg-card/95' : 'oakai:border-dashed oakai:border-primary/50 oakai:bg-card/90'
              }`}
            >
              <ArrowDownToLineIcon aria-hidden className="oakai:size-4 oakai:shrink-0" />
              <span className="oakai:line-clamp-2">Drop to take {drag.model.name} off its node</span>
            </div>
          ) : null}
        </div>
      )}
    </aside>
  );
}

function DiffCount({ count, kind }: { count: number; kind: 'added' | 'removed' }) {
  if (count === 0) return null;
  const added = kind === 'added';
  return (
    <DiffBadge
      added={added}
      className="oakai:rounded-md oakai:leading-6 oakai:font-semibold oakai:tabular-nums"
    >
      {count}
      <span className="oakai:sr-only">{added ? ' to deploy' : ' to remove'}</span>
    </DiffBadge>
  );
}

function BoardBox({ box, children }: { box: Box; children: React.ReactNode }) {
  return (
    <div className="oakai:absolute" style={{ left: box.x, top: box.y, width: box.width, height: box.height }}>
      {children}
    </div>
  );
}

/** Only shown while there is something to apply. */
function ApplyBar({
  plan,
  lingering,
  applying,
  beside,
  onApply,
  onDiscard,
}: {
  plan: Plan;
  lingering: readonly Deployment[];
  applying: boolean;
  /** The model list is open, so on wide windows the bar centers in the space next to it. */
  beside: boolean;
  onApply: () => void;
  onDiscard: () => void;
}) {
  const pending = planSize(plan) > 0;
  const visible = pending || applying;
  const summary = applying
    ? 'Applying changes'
    : pending
      ? [
          plan.added.length > 0 ? `${plan.added.length} to deploy` : '',
          plan.removed.length > 0 ? `${plan.removed.length} to remove` : '',
        ]
          .filter(Boolean)
          .join(', ')
      : 'No pending changes';
  return (
    <>
      {/* Outside the bar, which goes inert when hidden, so the change is still announced. */}
      <p role="status" className="oakai:sr-only">
        {summary}
      </p>
      {/* At the top because the canvas keeps the wheel for panning, so the page cannot be
          scrolled to reach a bar at the bottom of a board taller than the window. */}
      <div
        inert={!visible}
        className={`oakai:absolute oakai:top-4 oakai:left-1/2 oakai:w-max oakai:max-w-[calc(100%-2rem)] oakai:-translate-x-1/2 oakai:max-lg:top-20 ${
          beside ? 'oakai:lg:left-[calc(50%+9rem)] oakai:lg:max-w-[calc(100%-20rem)]' : ''
        } oakai:transition-[opacity,translate] oakai:duration-200 ${
          visible ? 'oakai:pointer-events-auto' : 'oakai:pointer-events-none oakai:-translate-y-3 oakai:opacity-0'
        }`}
      >
        <div className={`${FLOATING} oakai:flex oakai:flex-wrap oakai:items-center oakai:gap-x-3 oakai:gap-y-1 oakai:py-1.5 oakai:pr-1.5 oakai:pl-4`}>
          <span className="oakai:text-sm oakai:font-medium oakai:whitespace-nowrap">Staged changes</span>
          <span className="oakai:flex oakai:items-center oakai:gap-1">
            <DiffCount kind="added" count={plan.added.length} />
            <DiffCount kind="removed" count={plan.removed.length} />
          </span>
          <div aria-hidden className="oakai:h-5 oakai:w-px oakai:bg-border oakai:max-sm:hidden" />
          <span className="oakai:flex oakai:items-center oakai:gap-1">
            <Button size="sm" variant="ghost" disabled={!pending || applying} onClick={onDiscard}>
              Discard
            </Button>
            <Button size="sm" disabled={!pending} loading={applying} onClick={onApply}>
              <CheckIcon aria-hidden />
              {applying ? 'Applying...' : 'Apply changes'}
            </Button>
          </span>
        </div>
        {lingering.length > 0 ? (
          <p
            role="alert"
            className={`${FLOATING} oakai:mt-2 oakai:flex oakai:max-w-md oakai:items-start oakai:gap-2 oakai:px-3 oakai:py-2 oakai:text-xs oakai:text-muted-foreground`}
          >
            <TriangleAlertIcon aria-hidden className="oakai:mt-0.5 oakai:size-4 oakai:shrink-0 oakai:text-warning" />
            <span>
              {lingering.map((d) => d.model_name).join(', ')} may still be downloading. The node
              keeps downloading until it finishes or times out, and the model cannot be placed on
              that node again until then.
            </span>
          </p>
        ) : null}
      </div>
    </>
  );
}

export function DeploymentsPage() {
  const nodesQuery = useNodes();
  const modelsQuery = useModels();
  const deploymentsQuery = useDeployments();
  const admin = useIsAdmin();
  const create = useCreateDeployment();
  const remove = useDeleteDeployment();
  const [plan, setPlan] = useState<Plan>(EMPTY_PLAN);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [applying, setApplying] = useState(false);
  // Decided before the first render, because the canvas fits its content only once.
  const [collapsed, setCollapsed] = useState(() => window.innerWidth < NARROW_BELOW);

  const nodes = useMemo(() => nodesQuery.data?.nodes ?? [], [nodesQuery.data]);
  const models = useMemo(() => modelsQuery.data ?? [], [modelsQuery.data]);
  const deployments = useMemo(() => deploymentsQuery.data ?? [], [deploymentsQuery.data]);
  // The plan is pruned against the listed nodes only: nothing new can go on a stand-in.
  const boardNodes = useMemo<BoardNode[]>(() => [...nodes, ...unlistedNodes(nodes, deployments)], [nodes, deployments]);
  const warnings = nodesQuery.data?.warnings ?? [];
  const drains = useMemo<Drain[]>(() => nodesQuery.data?.drains ?? [], [nodesQuery.data]);

  // The data refreshes underneath the plan; entries that lost their subject are dropped.
  useEffect(() => {
    if (deploymentsQuery.data && modelsQuery.data && nodesQuery.data) {
      // Refetches arrive from the server, which is the external system this effect follows; the
      // plan is user state, so it is pruned rather than derived from the data.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPlan((current) => prune(current, deployments, models, nodes));
    }
  }, [deployments, models, nodes, deploymentsQuery.data, modelsQuery.data, nodesQuery.data]);

  // Built once per data or plan change: the layout, every card and every palette count read it.
  const slots = useMemo(
    () => new Map(boardNodes.map((node) => [nodeKey(node), slotsOn(node, deployments, models, plan)])),
    [boardNodes, deployments, models, plan],
  );
  const slotsOfNode = useCallback((node: Node) => slots.get(nodeKey(node)) ?? [], [slots]);
  const placedCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const list of slots.values()) {
      for (const s of list) {
        if (s.kind !== 'removing' && s.model) counts.set(s.model.id, (counts.get(s.model.id) ?? 0) + 1);
      }
    }
    return counts;
  }, [slots]);
  const layout = useMemo(
    () =>
      layoutBoard(
        boardNodes,
        (node) => slotsOfNode(node).length,
        (node) => drainsOn(node, drains).length,
      ),
    [boardNodes, slotsOfNode, drains],
  );
  const routes = useMemo(
    () =>
      layout.items.flatMap((item) => {
        if (item.kind !== 'worker') return [];
        const route = routeOf(slotsOfNode(item.node));
        return route ? [{ card: item, route }] : [];
      }),
    [layout, slotsOfNode],
  );
  // The board needs all three: without one of them it would show nodes as empty that are not. A
  // failed refresh keeps the data it had, and the shell reports it.
  const queries = [
    { query: nodesQuery, title: 'Could not load the nodes' },
    { query: modelsQuery, title: 'Could not load the models' },
    { query: deploymentsQuery, title: 'Could not load the deployments' },
  ];
  const failed = queries.filter(({ query }) => query.isLoadingError);
  const publicUrl = usePublicUrl().data;
  // No scheme, to save width.
  const endpoint = publicUrl ? baseUrl(publicUrl).replace(/^https?:\/\//, '') : '/v1';
  const editable = admin && !applying;
  const board = useMemo<Board>(
    () => ({
      admin: editable,
      models,
      drag,
      slotsOn: slotsOfNode,
      drainsOn: (node) => drainsOn(node, drains),
      onDrop: (target) => {
        if (!drag) return;
        const lifted = drag.from ? unassign(plan, drag.from.slot, drag.from.node) : plan;
        setPlan(assign(lifted, drag.model, target, deployments));
        setDrag(null);
      },
      onPlace: (node, model) => setPlan(assign(plan, model, node, deployments)),
      onDragSlot: (node, slot) => slot.model && setDrag({ model: slot.model, from: { node, slot } }),
      onDragEnd: () => setDrag(null),
      onUnassign: (node, slot) => setPlan(unassign(plan, slot, node)),
      onRestore: (deployment) => setPlan(restore(plan, deployment.id)),
    }),
    [editable, drag, deployments, drains, models, plan, slotsOfNode],
  );
  const placed = (model: Model) => placedCounts.get(model.id) ?? 0;

  // One at a time, removals first so their capacity is on its way back before anything new lands.
  // What fails stays in the plan (the shell toasts the reason) so it can be retried or dropped.
  const apply = async () => {
    setApplying(true);
    const failed: Plan = { added: [], removed: [] };
    for (const id of plan.removed) {
      const deployment = deployments.find((d) => d.id === id);
      if (!deployment) continue;
      await remove.mutateAsync(deployment).catch(() => failed.removed.push(id));
    }
    for (const a of plan.added) {
      await create
        .mutateAsync({ model_id: a.modelId, cluster: a.cluster, node: a.node })
        .catch(() => failed.added.push(a));
    }
    setPlan(failed);
    setApplying(false);
  };

  return (
    // Radix tooltips throw without a provider, and the page should not rely on the shell's. The
    // delay is longer than the shell's instant one because the board is dense with icon buttons
    // and tips would flicker on every pass of the pointer.
    <TooltipProvider delayDuration={300}>
      <Page
        title="Deployments"
        description="Which model runs on which worker node. Changes are planned on the canvas and take effect when you apply them."
        width="full"
        fill
      >
        <UnsavedChangesGuard when={planSize(plan) > 0} />
        {warnings.length > 0 ? (
          <Alert variant="warning">
            <TriangleAlertIcon aria-hidden />
            <AlertTitle>The node list may be incomplete</AlertTitle>
            <AlertDescription>
              {warnings.length === 1 ? (
                <p>{warnings[0]}</p>
              ) : (
                <ul className="oakai:list-disc oakai:space-y-0.5 oakai:pl-4">
                  {warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              )}
            </AlertDescription>
          </Alert>
        ) : null}
        {failed[0] ? (
          <QueryErrorAlert
            title={failed[0].title}
            error={failed[0].query.error}
            onRetry={() => failed.forEach(({ query }) => void query.refetch())}
          />
        ) : queries.some(({ query }) => query.isPending) ? (
          <Skeleton className="oakai:h-96 oakai:w-full oakai:rounded-lg" />
        ) : boardNodes.length === 0 ? (
          <EmptyState icon={<ServerIcon />} title="No worker nodes" description="Oakestra reported no nodes." />
        ) : (
          <div className="oakai:h-full oakai:min-h-96 oakai:overflow-hidden oakai:rounded-lg oakai:border oakai:bg-muted/30">
            <BoardContext value={board}>
              <Canvas
                label="Deployment canvas"
                contentWidth={layout.width}
                contentHeight={layout.height}
                insetLeft={collapsed ? 0 : PALETTE_INSET}
                overlay={
                  <>
                    <div className="oakai:pointer-events-auto oakai:absolute oakai:top-4 oakai:left-4">
                      <ModelPalette
                        models={models}
                        placed={placed}
                        admin={editable}
                        drag={drag}
                        collapsed={collapsed}
                        onToggle={() => setCollapsed((current) => !current)}
                        onDragModel={(model) => setDrag({ model })}
                        onDragEnd={() => setDrag(null)}
                        onDropBack={() => {
                          if (drag?.from) setPlan(unassign(plan, drag.from.slot, drag.from.node));
                          setDrag(null);
                        }}
                      />
                    </div>
                    {admin ? (
                      <ApplyBar
                        plan={plan}
                        lingering={lingeringRemovals(plan, deployments)}
                        applying={applying}
                        beside={!collapsed}
                        onApply={() => void apply()}
                        onDiscard={() => setPlan(EMPTY_PLAN)}
                      />
                    ) : null}
                  </>
                }
              >
                {/* On top so the ports on the card edges show. Routes only use the gaps, so they
                    never cover a card. */}
                {layout.items.map((item) =>
                  item.kind === 'cluster' ? (
                    <BoardBox key={`cluster:${item.name}`} box={item}>
                      <ClusterFrame name={item.name} workers={item.workers} />
                    </BoardBox>
                  ) : null,
                )}
                <BoardBox box={layout.gateway}>
                  <GatewayCard
                    endpoint={endpoint}
                    live={routes.filter((r) => r.route === 'live').length}
                    planned={routes.filter((r) => r.route === 'planned').length}
                  />
                </BoardBox>
                {layout.items.map((item) =>
                  item.kind === 'worker' ? (
                    <BoardBox key={nodeKey(item.node)} box={item}>
                      <WorkerCard node={item.node} />
                    </BoardBox>
                  ) : null,
                )}
                <RouteLines
                  gateway={layout.gateway}
                  routes={routes}
                  width={layout.width}
                  height={layout.height}
                />
              </Canvas>
            </BoardContext>
          </div>
        )}
      </Page>
    </TooltipProvider>
  );
}
