import { FormSection } from '@oakestra/ui';
import { SegmentedField, SettingsForm, useSchemaForm } from '@oakestra/ui/form';
import { useWatch } from 'react-hook-form';
import { z } from 'zod';

import { useSaveSettings } from '../../api';
import { tokensHint, windowSpan } from '../../tokens';
import type { AccessSettings, QuotaWindow } from '../../types';
import { TokenLimitField, tokenLimit } from './limit';

const schema = z.object({ tokens: tokenLimit, window: z.string() });

type Values = z.infer<typeof schema>;

/** The limit of every user without their own, and the window all limits count in. */
export function DefaultLimitForm({ access }: { access: AccessSettings }) {
  const save = useSaveSettings();
  const saved = access.default_quota;
  const form = useSchemaForm({
    schema,
    values: saved,
    onSubmit: async (next) => {
      if (next.tokens === saved.tokens && next.window === saved.window) return;
      await save.mutateAsync({
        access: { default_quota: { tokens: next.tokens, window: next.window as QuotaWindow } },
      });
    },
  });

  return (
    <SettingsForm form={form} errorTitle="Could not save the settings">
      <FormSection
        id="default-limit"
        title="Default limit"
        description="How many tokens each user may use, prompt and answer together. The request that crosses the limit still finishes. Give a single user their own limit under Access; administrators are unlimited unless they have one."
      >
        <DefaultLimitFields windows={access.windows} />
      </FormSection>
    </SettingsForm>
  );
}

function DefaultLimitFields({ windows }: { windows: QuotaWindow[] }) {
  const [tokens, window] = useWatch<Values, ['tokens', 'window']>({ name: ['tokens', 'window'] });
  return (
    <>
      <TokenLimitField
        name="tokens"
        label="Default limit"
        description={
          tokens === null
            ? 'Users without their own limit are unlimited.'
            : tokensHint(tokens, window as QuotaWindow)
        }
      />
      <SegmentedField
        name="window"
        label="Counted over"
        description="The same for everyone, including users with their own limit."
        options={windows.map((w) => ({ value: w, label: windowSpan(w) }))}
      />
    </>
  );
}
