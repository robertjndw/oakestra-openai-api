import { useAddonPath, useSearchParam } from '@oakestra/dashboard-sdk';
import {
  Badge,
  Button,
  cn,
  EmptyState,
  focusRingClassName,
  formatPercent,
  Item,
  ItemActions,
  ItemContent,
  ItemTitle,
  MetaList,
  Page,
  QueryState,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Stack,
  StatCard,
  StatGroup,
  Tabs,
  TabsList,
  TabsTrigger,
  ToggleGroup,
  ToggleGroupItem,
} from '@oakestra/ui';
import { ChartCard } from '@oakestra/ui/chart';
import { DataList, type DataListSortOption } from '@oakestra/ui/data-table';
import { ActivityIcon, XIcon } from 'lucide-react';
import { useMemo } from 'react';
import { Link, useSearchParams } from 'react-router';

import { useCanUse, useIsAdmin, useKeys, useUsage } from '../api';
import { GROUP_NAMES, UsageChart, type UsageMetric } from '../components/usage-chart';
import { Swatch, useSeriesColors, type SeriesColor } from '../components/usage-colors';
import { formatCount, formatMs, formatTps } from '../lib';
import type { UsageGroup, UsageGroupBy, UsageRange, UsageReport } from '../types';

const RANGES: readonly UsageRange[] = ['24h', '7d', '30d'];
const GROUPS: readonly { value: UsageGroupBy; label: string }[] = [
  { value: 'source', label: 'Source' },
  { value: 'api_key', label: 'API key' },
  { value: 'model', label: 'Model' },
  { value: 'node', label: 'Node' },
  { value: 'user', label: 'User' },
  { value: 'type', label: 'Type' },
];
const METRICS: readonly { value: UsageMetric; label: string }[] = [
  { value: 'tokens', label: 'Tokens' },
  { value: 'requests', label: 'Requests' },
];

const isRange = (v: string): v is UsageRange => (RANGES as readonly string[]).includes(v);
const isGroupBy = (v: string): v is UsageGroupBy => GROUPS.some((g) => g.value === v);
const isMetric = (v: string): v is UsageMetric => METRICS.some((m) => m.value === v);

export function UsagePage() {
  const path = useAddonPath();
  const admin = useIsAdmin();
  const canUse = useCanUse();
  const [rangeParam, setRange] = useSearchParam('range', '24h');
  const [groupParam, setGroupBy] = useSearchParam('group_by', 'source');
  const [metricParam, setMetric] = useSearchParam('metric', 'tokens');
  const [apiKeyId, setApiKeyId] = useSearchParam('api_key_id');
  const range = isRange(rangeParam) ? rangeParam : '24h';
  // Per-user grouping is an admin view; the backend scopes everyone else to their own rows.
  const groupBy = isGroupBy(groupParam) && (admin || groupParam !== 'user') ? groupParam : 'source';
  const metric = isMetric(metricParam) ? metricParam : 'tokens';

  const usage = useUsage({ range, groupBy, apiKeyId });
  const keys = useKeys();
  // Usage outlives revoked keys, which the key list no longer returns.
  const keyName = keys.data ? (keys.data.find((k) => k.id === apiKeyId)?.name ?? 'revoked key') : '...';

  return (
    <Page
      title="Usage"
      description={
        admin
          ? 'Requests and tokens served by the endpoint, per key, model, node, user or type.'
          : 'Your requests and tokens, per key, model or type.'
      }
      actions={
          <div className="oakai:flex oakai:flex-wrap oakai:items-center oakai:gap-2">
            <ToggleGroup
              type="single"
              variant="outline"
              aria-label="Time range"
              value={range}
              // Radix reports "" when the active item is clicked again; keep the range instead.
              onValueChange={(value) => value && setRange(value)}
            >
              {RANGES.map((value) => (
                <ToggleGroupItem key={value} value={value} aria-label={`Last ${value}`} className="oakai:px-3">
                  {value}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            <Select value={groupBy} onValueChange={setGroupBy}>
              <SelectTrigger aria-label="Group by" className="oakai:w-44">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {GROUPS.filter((group) => admin || group.value !== 'user').map((group) => (
                  <SelectItem key={group.value} value={group.value}>
                    Group by {GROUP_NAMES[group.value]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        }
    >
      {apiKeyId ? (
        <div className="oakai:flex oakai:flex-wrap oakai:items-center oakai:gap-2" aria-label="Active filters">
          <Badge variant="secondary" className="oakai:gap-1 oakai:pr-1">
            API key: {keyName}
            <button
              type="button"
              aria-label="Show every API key"
              className={cn('oakai:rounded-full oakai:p-0.5 oakai:transition-colors oakai:hover:bg-muted', focusRingClassName)}
              onClick={() => setApiKeyId('')}
            >
              <XIcon aria-hidden className="oakai:size-3" />
            </button>
          </Badge>
        </div>
      ) : null}

      <QueryState query={usage} errorTitle="Could not load the usage" placeholder={<UsageSkeleton />}>
        {(report) =>
          report.total.requests === 0 ? (
        <EmptyState
          icon={<ActivityIcon />}
          title={apiKeyId ? 'No requests with this key' : 'No requests yet'}
          description={
            apiKeyId
              ? `This key sent nothing in the last ${range}.`
              : `${
                  admin
                    ? 'Requests show up here once a client calls the endpoint or someone uses the Playground.'
                    : 'Your requests show up here once a client calls the endpoint with one of your keys or you use the Playground.'
                } Nothing arrived in the last ${range}.`
          }
          actions={
            canUse && !apiKeyId ? (
              <Button asChild variant="outline">
                <Link to={path('playground')}>Open the Playground</Link>
              </Button>
            ) : undefined
          }
        />
          ) : (
            // The previous report stays up while a new range or grouping loads, dimmed.
            <Stack
              gap="lg"
              aria-busy={usage.isPlaceholderData || undefined}
              className={cn('oakai:transition-opacity', usage.isPlaceholderData && 'oakai:opacity-60')}
            >
              <UsageBody report={report} metric={metric} onMetric={setMetric} />
            </Stack>
          )
        }
      </QueryState>
    </Page>
  );
}

function UsageSkeleton() {
  return (
    <Stack gap="lg" aria-busy>
      <StatGroup className="oakai:lg:grid-cols-5">
        {['Requests', 'Tokens', 'Error rate', 'Avg time to first token', 'Output speed'].map((label) => (
          <StatCard key={label} label={label} value={undefined} hint="" loading />
        ))}
      </StatGroup>
      <ChartCard title="Tokens over time" height={288} loading />
    </Stack>
  );
}

function UsageBody({
  report,
  metric,
  onMetric,
}: {
  report: UsageReport;
  metric: UsageMetric;
  onMetric: (metric: string) => void;
}) {
  const { total } = report;
  const errorRate = total.requests > 0 ? (total.errors / total.requests) * 100 : 0;
  const colors = useSeriesColors(report);
  return (
    <>
      <StatGroup className="oakai:lg:grid-cols-5">
        <StatCard label="Requests" value={formatCount(total.requests)} hint={`last ${report.range}`} />
        <StatCard
          label="Tokens"
          value={formatCount(total.prompt_tokens + total.completion_tokens)}
          hint={`${formatCount(total.prompt_tokens)} in / ${formatCount(total.completion_tokens)} out`}
        />
        <StatCard
          label="Error rate"
          value={formatPercent(errorRate, errorRate > 0 && errorRate < 10 ? 1 : 0)}
          hint={`${formatCount(total.errors)} failed`}
          tone={errorRate >= 5 ? 'destructive' : errorRate > 0 ? 'warning' : 'default'}
        />
        <StatCard label="Avg time to first token" value={formatMs(total.avg_ttft_ms)} hint="from the gateway" />
        <StatCard label="Output speed" value={formatTps(total.output_tps)} hint="output tokens, end to end" />
      </StatGroup>
      <ChartCard
        title={metric === 'tokens' ? 'Tokens over time' : 'Requests over time'}
        description={`Per ${bucketName(report.bucket_sec)}, stacked by ${GROUP_NAMES[report.group_by]}.`}
        actions={
          // Two views of the same chart, so a segmented switch rather than a filter.
          <Tabs value={metric} onValueChange={onMetric}>
            <TabsList variant="segmented" aria-label="Chart metric">
              {METRICS.map((m) => (
                <TabsTrigger key={m.value} value={m.value}>
                  {m.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        }
        height={288}
        // The frame is h-full for grid cells; as a direct child of the page column that would be
        // the height of the whole page.
        className="oakai:h-auto"
      >
        <UsageChart report={report} metric={metric} colors={colors} className="oakai:h-full" />
      </ChartCard>
      <GroupList report={report} colors={colors} />
    </>
  );
}

function bucketName(sec: number): string {
  if (sec === 3600) return 'hour';
  if (sec === 86400) return 'day';
  return `${sec / 3600} hours`;
}

const SORT_OPTIONS: readonly DataListSortOption<UsageGroup>[] = [
  {
    id: 'share',
    label: 'Most tokens',
    value: (g) => g.prompt_tokens + g.completion_tokens,
    desc: true,
  },
  { id: 'requests', label: 'Most requests', value: (g) => g.requests, desc: true },
  { id: 'errors', label: 'Most errors', value: (g) => g.errors, desc: true },
  { id: 'name', label: 'Name', value: (g) => g.label },
];

function GroupList({ report, colors }: { report: UsageReport; colors: SeriesColor[] }) {
  const [, setParams] = useSearchParams();
  // Groups and series share their order, so a group's color is its series' color.
  const colorOf = useMemo(() => {
    const byRow = new Map(report.groups.map((g, i) => [g, colors[i]!]));
    return (g: UsageGroup) => byRow.get(g)!;
  }, [report.groups, colors]);
  const grand = report.total.prompt_tokens + report.total.completion_tokens;
  const groupBy = report.group_by;
  // Two setters in a row would each start from the same URL and the second would undo the
  // first, so both params go in one update.
  const focusKey = (id: string) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        next.set('api_key_id', id);
        next.set('group_by', 'model');
        return next;
      },
      { replace: true },
    );

  return (
    <DataList
      label={`Usage by ${GROUP_NAMES[groupBy]}`}
      noun={GROUP_NAMES[groupBy]}
      data={report.groups}
      getRowId={(g) => (g.other ? '__other' : `k:${g.key}`)}
      sortOptions={SORT_OPTIONS}
      hideSearch
      renderItem={(g) => {
        const tokens = g.prompt_tokens + g.completion_tokens;
        const pct = grand > 0 ? (tokens / grand) * 100 : 0;
        const color = colorOf(g);
        let name: React.ReactNode = g.label;
        if (groupBy === 'api_key' && !g.other && g.key !== '') {
          name = (
            <button
              type="button"
              className={cn('oakai:rounded-sm oakai:underline-offset-4 oakai:hover:underline', focusRingClassName)}
              title="Show only this key"
              onClick={() => focusKey(g.key)}
            >
              {g.label}
            </button>
          );
        } else if (groupBy === 'node' && !g.other && g.key !== '') {
          name = <span className="oakai:font-mono">{g.label}</span>;
        }
        return (
          <Item size="sm" className="oakai:flex-wrap">
            <ItemContent className="oakai:min-w-48">
              <ItemTitle className={cn(g.other && 'oakai:text-muted-foreground')}>
                <Swatch color={color} />
                {name}
              </ItemTitle>
              <MetaList size="xs" className="oakai:tabular-nums">
                <span>{formatCount(g.requests)} requests</span>
                <span>
                  {formatCount(g.prompt_tokens)} in / {formatCount(g.completion_tokens)} out
                </span>
                <span className={g.errors > 0 ? 'oakai:text-destructive' : undefined}>
                  {formatCount(g.errors)} errors
                </span>
                <span>
                  TTFT <span>{formatMs(g.avg_ttft_ms)}</span>
                </span>
                <span>{formatTps(g.output_tps)}</span>
              </MetaList>
            </ItemContent>
            <ItemActions>
              <div className="oakai:flex oakai:items-center oakai:gap-2" title={`${formatPercent(pct)} of tokens`}>
                <div className="oakai:h-1.5 oakai:w-24 oakai:overflow-hidden oakai:rounded-full oakai:bg-muted">
                  <div
                    className="oakai:h-full oakai:rounded-full"
                    style={{ backgroundColor: color, width: `${pct}%` }}
                  />
                </div>
                <span className="oakai:w-9 oakai:text-right oakai:text-xs oakai:text-muted-foreground oakai:tabular-nums">
                  {formatPercent(pct, 0)}
                </span>
              </div>
            </ItemActions>
          </Item>
        );
      }}
    />
  );
}
