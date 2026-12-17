/**
 * How a model's free-form labels map onto the dialog: `domains`, `tier` and `speed` get their own
 * fields, everything else is a key/value list. The backend replaces the whole label map on a
 * save, so a label the user did not touch must come back byte for byte, including values the
 * dialog has no field for (an unknown `tier` set through the API).
 */

export interface LabelPair {
  key: string;
  value: string;
}

export interface LabelFields {
  domains: string[];
  /** The raw value; '' when the model has no tier. */
  tier: string;
  /** The raw value; '' when the speed is measured. */
  speed: string;
  others: LabelPair[];
}

export interface LabelIssue {
  path: (string | number)[];
  message: string;
}

/** The strategy reads label keys trimmed and lowercased, so the dialog compares them that way. */
export const normalizeKey = (key: string): string => key.trim().toLowerCase();

export const DOMAIN_NAME = /^[a-z0-9-]+$/;

export const TIERS = ['small', 'large'] as const;

export const SPEEDS = ['fast', 'slow'] as const;

const SPECIAL = new Set(['domains', 'tier', 'speed']);

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((item, i) => item === b[i]);

/** Names from a comma-separated `domains` value, trimmed, empty ones dropped, as written. */
export const splitDomains = (value: string): string[] =>
  value
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean);

/** The domains a strategy would read: lowercased, valid names only, each once. */
export function effectiveDomains(value: string | undefined): string[] {
  if (!value) return [];
  const seen = new Set<string>();
  for (const name of splitDomains(value)) {
    const lower = name.toLowerCase();
    if (DOMAIN_NAME.test(lower)) seen.add(lower);
  }
  return [...seen];
}

const labelEntry = (labels: Record<string, string>, special: string): [string, string] | undefined =>
  Object.entries(labels).find(([key]) => normalizeKey(key) === special);

export function labelFields(labels: Record<string, string> | undefined): LabelFields {
  const all = labels ?? {};
  return {
    domains: splitDomains(labelEntry(all, 'domains')?.[1] ?? ''),
    tier: labelEntry(all, 'tier')?.[1] ?? '',
    speed: labelEntry(all, 'speed')?.[1] ?? '',
    others: Object.entries(all)
      .filter(([key]) => !SPECIAL.has(normalizeKey(key)))
      .map(([key, value]) => ({ key, value })),
  };
}

/** What the domains field holds after the user typed: trimmed, lowercased, each once. */
export function cleanDomains(domains: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const name of domains) {
    const lower = name.trim().toLowerCase();
    if (lower) seen.add(lower);
  }
  return [...seen];
}

/**
 * The label map to save. Fields equal to what the model had are copied from the stored map
 * untouched, and only changed ones are written normalized.
 */
export function buildLabels(
  original: Record<string, string> | undefined,
  fields: LabelFields,
): Record<string, string> {
  const stored = original ?? {};
  const initial = labelFields(stored);
  const out: Record<string, string> = {};

  for (const pair of fields.others) {
    if (stored[pair.key] === pair.value) out[pair.key] = pair.value;
    else out[pair.key.trim()] = pair.value.trim();
  }

  const keep = (special: string) => {
    for (const [key, value] of Object.entries(stored)) {
      if (normalizeKey(key) === special) out[key] = value;
    }
  };
  if (sameList(fields.domains, initial.domains)) keep('domains');
  else {
    const domains = cleanDomains(fields.domains);
    if (domains.length > 0) out.domains = domains.join(',');
  }
  for (const name of ['tier', 'speed'] as const) {
    if (fields[name] === initial[name]) keep(name);
    else if (fields[name].trim()) out[name] = fields[name].trim();
  }
  return out;
}

/** Problems that would make the saved labels wrong or ambiguous. Paths are relative to the fields. */
export function validateLabels(
  original: Record<string, string> | undefined,
  fields: LabelFields,
): LabelIssue[] {
  const issues: LabelIssue[] = [];
  const initial = labelFields(original);
  // An untouched value goes back as stored, so only edits are held to the naming rule.
  if (!sameList(fields.domains, initial.domains)) {
    const bad = cleanDomains(fields.domains).filter((name) => !DOMAIN_NAME.test(name));
    if (bad.length > 0) {
      issues.push({
        path: ['domains'],
        message: `Use lowercase letters, digits and '-' only: ${bad.join(', ')}.`,
      });
    }
  }
  const seen = new Set<string>();
  fields.others.forEach((pair, index) => {
    const key = normalizeKey(pair.key);
    if (!key) issues.push({ path: ['others', index, 'key'], message: 'Enter a key.' });
    else if (SPECIAL.has(key)) {
      issues.push({
        path: ['others', index, 'key'],
        message: `Set this under ${{ domains: 'Good at', tier: 'Size', speed: 'Speed' }[key]}.`,
      });
    } else if (seen.has(key)) {
      issues.push({ path: ['others', index, 'key'], message: 'This key is used twice.' });
    }
    seen.add(key);
  });
  return issues;
}
