import { ConfirmDialog, FormSection } from '@oakestra/ui';
import {
  ChoiceField,
  SegmentedField,
  SelectField,
  SettingsForm,
  useSchemaForm,
} from '@oakestra/ui/form';
import { useMemo, useRef, useState } from 'react';
import { useWatch } from 'react-hook-form';
import { z } from 'zod';

import { type SettingsChange, useSaveSettings } from '../../api';
import { TokenField } from '../../components/token-field';
import { groupTokens, parseTokens, tokensHint, windowName } from '../../tokens';
import type { AccessPolicy, AccessSettings, QuotaWindow, Settings } from '../../types';
import { tokensProblem } from './limit';
import { accessImpact, type AccessRow, type Impact, impactText, narrows } from './model';

export const POLICY_INFO: Record<AccessPolicy, { label: string; description: string }> = {
  admins: {
    label: 'Administrators only',
    description: 'Nobody else can open the Playground or create keys.',
  },
  granted: {
    label: 'Selected users',
    description: 'Administrators, plus the users you switch on below.',
  },
  everyone: {
    label: 'All dashboard users',
    description: 'Anyone who can sign in to the dashboard.',
  },
};

/** Mirrors the strategies registered in internal/scheduler; unknown names get a generic line. */
const STRATEGY_DESCRIPTIONS: Record<string, string> = {
  'least-inflight':
    'Sends each request to the ready deployment with the fewest requests in flight, then the lowest known time to first token.',
};

const PRESETS = [100_000, 1_000_000, 10_000_000];

const schema = z
  .object({
    policy: z.string(),
    limitMode: z.enum(['unlimited', 'limited']),
    tokens: z.string(),
    window: z.string(),
    strategy: z.string(),
  })
  .superRefine((value, ctx) => {
    if (value.limitMode === 'limited' && parseTokens(value.tokens) === null) {
      ctx.addIssue({ code: 'custom', path: ['tokens'], message: tokensProblem(value.tokens) });
    }
  });

type Values = z.infer<typeof schema>;

const valuesOf = (settings: Settings, access: AccessSettings): Values => ({
  policy: access.policy,
  limitMode: access.default_quota.tokens === null ? 'unlimited' : 'limited',
  tokens: access.default_quota.tokens === null ? '' : groupTokens(access.default_quota.tokens),
  window: access.default_quota.window,
  strategy: settings.scheduler.strategy,
});

/**
 * Only what differs from the saved state is sent: a policy or limit taken from the cache could
 * undo a change made in another tab meanwhile.
 */
function changeOf(values: Values, settings: Settings, access: AccessSettings): SettingsChange {
  const change: SettingsChange = {};
  if (values.strategy !== settings.scheduler.strategy) {
    // The strategy's own config is kept as the backend returned it.
    change.scheduler = { strategy: values.strategy, config: settings.scheduler.config };
  }
  const accessChange: NonNullable<SettingsChange['access']> = {};
  if (values.policy !== access.policy) accessChange.policy = values.policy as AccessPolicy;
  const tokens = values.limitMode === 'limited' ? parseTokens(values.tokens) : null;
  if (tokens !== access.default_quota.tokens || values.window !== access.default_quota.window) {
    accessChange.default_quota = { tokens, window: values.window as QuotaWindow };
  }
  if (Object.keys(accessChange).length > 0) change.access = accessChange;
  return change;
}

/**
 * Policy, default limit and scheduler: one draft, saved together. Narrowing the policy so that
 * someone loses access asks first, from inside the save.
 */
export function GeneralSettings({
  settings,
  access,
  rows,
  directoryAvailable,
}: {
  settings: Settings;
  access: AccessSettings;
  rows: AccessRow[];
  directoryAvailable: boolean;
}) {
  const save = useSaveSettings();
  const values = useMemo(() => valuesOf(settings, access), [settings, access]);
  const [confirming, setConfirming] = useState<{ policy: AccessPolicy; impact: Impact } | null>(
    null,
  );
  const decision = useRef<((confirmed: boolean) => void) | null>(null);

  const settle = (confirmed: boolean) => {
    decision.current?.(confirmed);
    decision.current = null;
    setConfirming(null);
  };

  const form = useSchemaForm({
    schema,
    values,
    onSubmit: async (next) => {
      const policy = next.policy as AccessPolicy;
      if (narrows(access.policy, policy)) {
        const impact = accessImpact(rows, access.policy, policy, directoryAvailable);
        if (impact.users > 0 || !impact.exact) {
          const confirmed = await new Promise<boolean>((resolve) => {
            decision.current = resolve;
            setConfirming({ policy, impact });
          });
          if (!confirmed) {
            // Declining keeps the policy and still saves the rest of the draft.
            form.setValue('policy', access.policy);
            next = { ...next, policy: access.policy };
          }
        }
      }
      const change = changeOf(next, settings, access);
      if (change.scheduler || change.access) await save.mutateAsync(change);
    },
  });

  return (
    <>
      <SettingsForm form={form} errorTitle="Could not save the settings">
        <FormSection
          id="access"
          title="Who can use Playground and API keys"
          description="Administrators always have access."
        >
          <ChoiceField
            name="policy"
            label="Access"
            options={access.policies.map((name) => ({
              value: name,
              label: POLICY_INFO[name]?.label ?? name,
              description: POLICY_INFO[name]?.description ?? 'A policy provided by this backend.',
            }))}
          />
        </FormSection>
        <FormSection
          id="default-limit"
          title="Default limit"
          description="How many tokens each user may use, counting prompt and completion. Administrators are unlimited unless they get their own limit. Limits are soft: the request that crosses one still finishes."
        >
          <DefaultLimitFields windows={access.windows} />
        </FormSection>
        <FormSection
          id="scheduler"
          title="Scheduler"
          description='Decides which ready model serves a request for model "auto".'
          collapsible
          summary={settings.scheduler.strategy}
        >
          <ChoiceField
            name="strategy"
            label="Strategy"
            options={settings.strategies.map((name) => ({
              value: name,
              label: name,
              description: STRATEGY_DESCRIPTIONS[name] ?? 'A custom strategy provided by this backend.',
            }))}
          />
        </FormSection>
      </SettingsForm>
      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => !open && settle(false)}
        title={`Switch to ${confirming ? (POLICY_INFO[confirming.policy]?.label ?? confirming.policy) : ''}?`}
        description={confirming ? impactText(confirming.impact) : undefined}
        confirmLabel="Restrict access"
        destructive
        onConfirm={() => settle(true)}
      />
    </>
  );
}

function DefaultLimitFields({ windows }: { windows: QuotaWindow[] }) {
  const [mode, tokens, window] = useWatch<Values, ['limitMode', 'tokens', 'window']>({
    name: ['limitMode', 'tokens', 'window'],
  });
  return (
    <>
      <SegmentedField
        name="limitMode"
        label="Default limit"
        description={
          mode === 'unlimited' ? 'Users without their own limit are unlimited.' : undefined
        }
        options={[
          { value: 'unlimited', label: 'Unlimited' },
          { value: 'limited', label: 'Limited' },
        ]}
      />
      {mode === 'limited' ? (
        <TokenField
          name="tokens"
          label="Tokens per user"
          layout="row"
          presets={PRESETS}
          hint={tokensHint(tokens, window as QuotaWindow)}
        />
      ) : null}
      <SelectField
        name="window"
        label="Window"
        description="The same for everyone, including users with their own limit."
        controlWidth="sm"
        options={windows.map((w) => ({ value: w, label: windowName(w) }))}
      />
    </>
  );
}
