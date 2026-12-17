import { FormSection, QueryState } from '@oakestra/ui';
import { ChoiceField, SettingsForm, useSchemaForm } from '@oakestra/ui/form';
import { useMemo } from 'react';
import { useWatch } from 'react-hook-form';
import { z } from 'zod';

import { useSaveSettings, useSettings } from '../../api';
import {
  parseSemanticConfig,
  schedulerConfigFor,
  SEMANTIC,
  validateSemantic,
} from '../../semantic-routing';
import type { Settings } from '../../types';
import { RoutingPreview } from './RoutingPreview';
import { SemanticFields } from './SemanticFields';
import { SettingsFrame } from './SettingsFrame';

/** Mirrors the strategies registered in internal/scheduler; unknown names get a generic line. */
const STRATEGY_DESCRIPTIONS: Record<string, string> = {
  'least-inflight':
    'Sends each request to the ready deployment with the fewest requests in flight, then the lowest known time to first token.',
  [SEMANTIC]:
    'Asks a decision model what a request is about, how hard it is and whether speed or quality matters more, then prefers the models labelled for that. Set the labels under Routing in the model dialog.',
};

const pair = z.object({ key: z.string(), value: z.string() });
const number = z.number().nullable();

const schema = z
  .object({
    strategy: z.string(),
    classifier: z.string(),
    default_domain: z.string(),
    min_probability: number,
    switch_probability: number,
    max_inflight: number,
    classify_timeout_ms: number,
    classify_chars: number,
    domains: z.array(z.object({ name: z.string(), description: z.string() })),
    rules: z.array(
      z.object({
        tokens_over: number,
        tools: z.enum(['any', 'yes', 'no']),
        hints: z.array(pair),
        keywords: z.array(z.string()),
        prefer: z.array(pair),
      }),
    ),
  })
  .superRefine((form, ctx) => {
    // The other strategies have no use for these fields, whatever they hold.
    if (form.strategy !== SEMANTIC) return;
    for (const issue of validateSemantic(form)) {
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
    }
  });

type Values = z.infer<typeof schema>;

export function SchedulerPage() {
  const settings = useSettings();
  return (
    <SettingsFrame>
      <QueryState query={settings} errorTitle="Could not load the settings" skeleton="form">
        {(settingsData) => <SchedulerForm settings={settingsData} />}
      </QueryState>
    </SettingsFrame>
  );
}

function SchedulerForm({ settings }: { settings: Settings }) {
  const save = useSaveSettings();
  const current = settings.scheduler;
  const values = useMemo<Values>(
    () => ({
      strategy: current.strategy,
      // Another strategy's config is not ours to read; its fields start at the defaults.
      ...parseSemanticConfig(current.strategy === SEMANTIC ? current.config : null),
    }),
    [current],
  );
  const form = useSchemaForm({
    schema,
    values,
    onSubmit: async (next) => {
      // Only the semantic strategy has fields here, so another one has nothing to save unless
      // the choice changed.
      if (next.strategy === current.strategy && next.strategy !== SEMANTIC) return;
      const { strategy: chosen, ...semantic } = next;
      await save.mutateAsync({
        scheduler: { strategy: chosen, config: schedulerConfigFor(chosen, semantic, current) },
      });
    },
  });
  const strategy = useWatch({ control: form.control, name: 'strategy' });

  return (
    <SettingsForm form={form} errorTitle="Could not save the settings">
      <FormSection
        id="scheduler"
        title="Scheduler"
        description='Decides which ready model serves a request for model "auto".'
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
      {strategy === SEMANTIC ? (
        <>
          <SemanticFields />
          <RoutingPreview />
        </>
      ) : null}
    </SettingsForm>
  );
}
