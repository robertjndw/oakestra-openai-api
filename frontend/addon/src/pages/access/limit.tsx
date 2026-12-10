import { SegmentedField } from '@oakestra/ui/form';
import { useWatch } from 'react-hook-form';
import { z } from 'zod';

import { TokenField } from '../../components/token-field';
import { groupTokens, parseTokens, tokensHint, windowName } from '../../tokens';
import type { AccessUserInput, QuotaWindow } from '../../types';

export type LimitMode = 'default' | 'custom' | 'unlimited';

/** One user's limit as a form edits it. */
export const limitSchema = z
  .object({
    mode: z.enum(['default', 'custom', 'unlimited']),
    tokens: z.string(),
  })
  .superRefine((value, ctx) => {
    if (value.mode !== 'custom' || parseTokens(value.tokens) !== null) return;
    ctx.addIssue({
      code: 'custom',
      path: ['tokens'],
      message: tokensProblem(value.tokens),
    });
  });

export type LimitDraft = z.infer<typeof limitSchema>;

/** Why a token amount cannot be saved, worded like the hint the field shows while typing. */
export const tokensProblem = (text: string) =>
  text.trim() === ''
    ? 'Enter an amount such as 500k or 1.5M.'
    : 'Use a whole number, or a shorthand such as 500k or 1.5M.';

export const draftOf = (
  input: { quota_override: boolean; token_quota: number | null } | null,
): LimitDraft => {
  if (!input?.quota_override) return { mode: 'default', tokens: '' };
  return input.token_quota === null
    ? { mode: 'unlimited', tokens: '' }
    : { mode: 'custom', tokens: groupTokens(input.token_quota) };
};

/** The quota half of a user save. The schema has made sure a custom amount parses. */
export function quotaOf(draft: LimitDraft): Omit<AccessUserInput, 'granted'> {
  if (draft.mode === 'default') return { quota_override: false, token_quota: null };
  if (draft.mode === 'unlimited') return { quota_override: true, token_quota: null };
  return { quota_override: true, token_quota: parseTokens(draft.tokens) ?? 0 };
}

const MODES = [
  { value: 'default', label: 'Default' },
  { value: 'custom', label: 'Custom' },
  { value: 'unlimited', label: 'Unlimited' },
] as const;

/** Default / Custom / Unlimited, with the amount under Custom. For a `limit` object in the form. */
export function LimitFields({
  defaultText,
  window,
  disabled,
}: {
  /** What Default means for these users: "1M per 30 days", "unlimited". */
  defaultText: string;
  window: QuotaWindow;
  disabled?: boolean;
}) {
  const [mode, tokens] = useWatch<{ limit: LimitDraft }, ['limit.mode', 'limit.tokens']>({
    name: ['limit.mode', 'limit.tokens'],
  });
  return (
    <>
      <SegmentedField
        name="limit.mode"
        label="Limit"
        layout="stack"
        options={MODES}
        disabled={disabled}
        description={
          mode === 'default'
            ? `Follows the default: ${defaultText}.`
            : mode === 'unlimited'
              ? 'No limit, whatever the default says.'
              : `Tokens per ${windowName(window)}, the window everyone shares.`
        }
      />
      {mode === 'custom' ? (
        <TokenField
          name="limit.tokens"
          label="Tokens"
          layout="stack"
          unit="tokens"
          hint={tokensHint(tokens, window)}
          disabled={disabled}
        />
      ) : null}
    </>
  );
}
