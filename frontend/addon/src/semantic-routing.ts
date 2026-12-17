/**
 * The `semantic` scheduler strategy's config as a form and as JSON, and the live routing preview.
 * Mirrors docs/semantic-routing.md; the backend stays the authority and rejects what it does not
 * accept. The stored config may belong to another strategy, so everything here reads it
 * defensively.
 */
import { DOMAIN_NAME, effectiveDomains, normalizeKey } from './model-labels';
import { capabilitiesOf } from './pages/playground/decision';
import { groupTokens } from './tokens';
import type { Deployment, Model } from './types';

export const SEMANTIC = 'semantic';
const LEAST_INFLIGHT = 'least-inflight';
export const MAX_DOMAINS = 26;

/** Display names. The config and the API use the registered ones. */
const STRATEGY_LABELS: Record<string, string> = {
  [LEAST_INFLIGHT]: 'Least busy',
  [SEMANTIC]: 'Best match',
};

/** A custom strategy has only its registered name. */
export const strategyLabel = (name: string): string => STRATEGY_LABELS[name] ?? name;

export const DEFAULTS = {
  default_domain: 'general',
  min_probability: 0.5,
  switch_probability: 0.8,
  max_inflight: 8,
  classify_timeout_ms: 1000,
  classify_chars: 2000,
} as const;

export const RANGES = {
  probability: { min: 0, max: 1 },
  classify_timeout_ms: { min: 50, max: 1500 },
  classify_chars: { min: 100, max: 20000 },
} as const;

/**
 * The stops of the fine-tuning sliders. Other values can be set through the API and stay until the
 * slider is moved.
 */
export const STEPS = {
  min_probability: [0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9],
  switch_probability: [0.5, 0.6, 0.7, 0.8, 0.9, 0.95],
  // 0 is "no limit", so it belongs after the largest number.
  max_inflight: [2, 4, 8, 16, 32, 0],
  classify_timeout_ms: [250, 500, 750, 1000, 1250, 1500],
  classify_chars: [500, 1000, 2000, 4000, 8000, 16000],
} as const;

export interface Pair {
  key: string;
  value: string;
}

export interface DomainRow {
  name: string;
  description: string;
}

/** Topics most installations start from. The descriptions are what the classifier reads. */
export const COMMON_TOPICS: readonly DomainRow[] = [
  { name: 'general', description: 'everyday questions and everything else' },
  { name: 'code', description: 'programming, debugging, shell commands, code review' },
  { name: 'math', description: 'calculations, proofs, statistics' },
  { name: 'writing', description: 'drafting, rewriting and summarizing text' },
  { name: 'translation', description: 'translating between languages' },
  { name: 'data', description: 'tables, SQL, data analysis and charts' },
  { name: 'legal', description: 'contracts, regulations, compliance' },
  { name: 'medical', description: 'symptoms, treatments, medication' },
];

/** What "Add common topics" fills an empty list with. */
export const STARTER_TOPICS = COMMON_TOPICS.slice(0, 4);

export type ToolsCondition = 'any' | 'yes' | 'no';

export interface RuleForm {
  tokens_over: number | null;
  tools: ToolsCondition;
  hints: Pair[];
  keywords: string[];
  prefer: Pair[];
}

/** The config as the form edits it; numbers are null while their input is empty. */
export interface SemanticForm {
  classifier: string;
  default_domain: string;
  min_probability: number | null;
  switch_probability: number | null;
  max_inflight: number | null;
  classify_timeout_ms: number | null;
  classify_chars: number | null;
  domains: DomainRow[];
  rules: RuleForm[];
}

export interface Issue {
  path: (string | number)[];
  message: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown, fallback: string): string =>
  typeof value === 'string' ? value : fallback;

const num = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

const pairs = (value: unknown): Pair[] =>
  isRecord(value) ? Object.entries(value).map(([key, v]) => ({ key, value: String(v) })) : [];

function parseRule(value: unknown): RuleForm {
  const rule = isRecord(value) ? value : {};
  const when = isRecord(rule.when) ? rule.when : {};
  return {
    tokens_over:
      typeof when.tokens_over === 'number' && Number.isFinite(when.tokens_over)
        ? when.tokens_over
        : null,
    tools: typeof when.tools === 'boolean' ? (when.tools ? 'yes' : 'no') : 'any',
    hints: pairs(when.hint),
    keywords: Array.isArray(when.keywords)
      ? when.keywords.filter((k): k is string => typeof k === 'string')
      : [],
    prefer: pairs(rule.prefer),
  };
}

export const emptyRule = (): RuleForm => ({
  tokens_over: null,
  tools: 'any',
  hints: [],
  keywords: [],
  prefer: [],
});

/** Ready-made rules for the "Add rule" menu. */
export const RULE_TEMPLATES: readonly { label: string; rule: () => RuleForm }[] = [
  {
    label: 'Long prompts to fast models',
    rule: () => ({ ...emptyRule(), tokens_over: 8000, prefer: [{ key: 'speed', value: 'fast' }] }),
  },
  {
    label: 'Urgent requests to fast models',
    rule: () => ({
      ...emptyRule(),
      keywords: ['urgent', 'asap'],
      prefer: [{ key: 'speed', value: 'fast' }],
    }),
  },
  {
    label: 'Tool use to large models',
    rule: () => ({ ...emptyRule(), tools: 'yes', prefer: [{ key: 'tier', value: 'large' }] }),
  },
  {
    label: 'Low priority to small models',
    rule: () => ({
      ...emptyRule(),
      hints: [{ key: 'priority', value: 'low' }],
      prefer: [{ key: 'tier', value: 'small' }],
    }),
  },
];

/** Any stored config (including none, or another strategy's) as form values with the defaults. */
export function parseSemanticConfig(config: unknown): SemanticForm {
  const c = isRecord(config) ? config : {};
  return {
    classifier: text(c.classifier, ''),
    default_domain: text(c.default_domain, DEFAULTS.default_domain) || DEFAULTS.default_domain,
    min_probability: num(c.min_probability, DEFAULTS.min_probability),
    switch_probability: num(c.switch_probability, DEFAULTS.switch_probability),
    max_inflight: num(c.max_inflight, DEFAULTS.max_inflight),
    classify_timeout_ms: num(c.classify_timeout_ms, DEFAULTS.classify_timeout_ms),
    classify_chars: num(c.classify_chars, DEFAULTS.classify_chars),
    domains: isRecord(c.domains)
      ? Object.entries(c.domains).map(([name, description]) => ({
          name,
          description: typeof description === 'string' ? description : '',
        }))
      : [],
    rules: Array.isArray(c.rules) ? c.rules.map(parseRule) : [],
  };
}

const toObject = (list: Pair[]): Record<string, string> =>
  Object.fromEntries(list.map((p) => [p.key.trim(), p.value.trim()]));

const cleanKeywords = (keywords: string[]) => keywords.map((k) => k.trim()).filter(Boolean);

export const conditionCount = (rule: RuleForm): number =>
  (rule.tokens_over !== null ? 1 : 0) +
  (rule.tools !== 'any' ? 1 : 0) +
  (rule.hints.length > 0 ? 1 : 0) +
  (cleanKeywords(rule.keywords).length > 0 ? 1 : 0);

const PREFERENCE_WORDS: Record<string, readonly string[]> = {
  tier: ['small', 'large'],
  speed: ['fast', 'slow'],
};

/** A rule as a sentence, with "..." for a half that is still missing. */
export function ruleSentence(rule: RuleForm): string {
  const when: string[] = [];
  if (rule.tokens_over !== null && !Number.isNaN(rule.tokens_over)) {
    when.push(`the prompt is over ${groupTokens(rule.tokens_over)} tokens`);
  }
  if (rule.tools !== 'any') when.push(rule.tools === 'yes' ? 'it uses tools' : 'it uses no tools');
  const keywords = cleanKeywords(rule.keywords);
  if (keywords.length > 0) when.push(`it mentions ${keywords.map((k) => `"${k}"`).join(' or ')}`);
  for (const hint of rule.hints) {
    if (hint.key.trim()) when.push(`${hint.key.trim()} is "${hint.value.trim()}"`);
  }

  const adjectives: string[] = [];
  const labels: string[] = [];
  for (const pair of rule.prefer) {
    const key = normalizeKey(pair.key);
    const value = pair.value.trim().toLowerCase();
    if (PREFERENCE_WORDS[key]?.includes(value)) adjectives.push(value);
    else if (key) labels.push(`${key}=${value}`);
  }
  const models = [...adjectives, 'models'].join(' ');
  const prefer =
    labels.length > 0 ? `${models} with ${labels.join(', ')}` : adjectives.length > 0 ? models : '...';
  return `If ${when.join(' and ') || '...'}, prefer ${prefer}`;
}

/** The JSON the backend takes. Every field is sent, so the saved config no longer depends on defaults. */
export function buildSemanticConfig(form: SemanticForm): Record<string, unknown> {
  return {
    classifier: form.classifier,
    default_domain: form.default_domain.trim(),
    min_probability: form.min_probability,
    switch_probability: form.switch_probability,
    max_inflight: form.max_inflight,
    classify_timeout_ms: form.classify_timeout_ms,
    classify_chars: form.classify_chars,
    domains: Object.fromEntries(form.domains.map((d) => [d.name.trim(), d.description.trim()])),
    rules: form.rules.map((rule) => {
      const when: Record<string, unknown> = {};
      if (rule.tokens_over !== null) when.tokens_over = rule.tokens_over;
      if (rule.tools !== 'any') when.tools = rule.tools === 'yes';
      if (rule.hints.length > 0) when.hint = toObject(rule.hints);
      const keywords = cleanKeywords(rule.keywords);
      if (keywords.length > 0) when.keywords = keywords;
      return { when, prefer: toObject(rule.prefer) };
    }),
  };
}

/**
 * The config to store for `strategy`: only its own, because the backend rejects unknown fields.
 * A custom strategy that was already selected keeps what it had, since this page has no form for
 * it; any other gets none.
 */
export function schedulerConfigFor(
  strategy: string,
  semantic: SemanticForm,
  current: { strategy: string; config: unknown },
): unknown {
  if (strategy === SEMANTIC) return buildSemanticConfig(semantic);
  if (strategy === current.strategy && strategy !== LEAST_INFLIGHT) return current.config ?? null;
  return null;
}

function checkNumber(
  issues: Issue[],
  path: string,
  value: number | null,
  min: number,
  max: number | undefined,
  whole: boolean,
) {
  if (value === null || Number.isNaN(value)) issues.push({ path: [path], message: 'Enter a number.' });
  else if (whole && !Number.isInteger(value)) issues.push({ path: [path], message: 'Use a whole number.' });
  else if (value < min || (max !== undefined && value > max)) {
    issues.push({
      path: [path],
      message: max === undefined ? `Use ${min} or more.` : `Use a number from ${min} to ${max}.`,
    });
  }
}

function checkPairs(issues: Issue[], path: (string | number)[], list: Pair[]) {
  const seen = new Set<string>();
  list.forEach((pair, i) => {
    const key = normalizeKey(pair.key);
    if (!key) issues.push({ path: [...path, i, 'key'], message: 'Enter a key.' });
    else if (seen.has(key)) issues.push({ path: [...path, i, 'key'], message: 'This key is used twice.' });
    seen.add(key);
  });
}

/** What the backend's factory checks: shapes, ranges and name syntax. */
export function validateSemantic(form: SemanticForm): Issue[] {
  const issues: Issue[] = [];
  const probability = RANGES.probability;
  checkNumber(issues, 'min_probability', form.min_probability, probability.min, probability.max, false);
  checkNumber(issues, 'switch_probability', form.switch_probability, probability.min, probability.max, false);
  checkNumber(issues, 'max_inflight', form.max_inflight, 0, undefined, true);
  checkNumber(issues, 'classify_timeout_ms', form.classify_timeout_ms, RANGES.classify_timeout_ms.min, RANGES.classify_timeout_ms.max, true);
  checkNumber(issues, 'classify_chars', form.classify_chars, RANGES.classify_chars.min, RANGES.classify_chars.max, true);

  const fallback = form.default_domain.trim();
  if (!fallback) issues.push({ path: ['default_domain'], message: 'Choose a topic.' });
  else if (!DOMAIN_NAME.test(fallback)) {
    issues.push({ path: ['default_domain'], message: "Use lowercase letters, digits and '-' only." });
  }

  if (form.domains.length > MAX_DOMAINS) {
    issues.push({ path: ['domains'], message: `At most ${MAX_DOMAINS} topics.` });
  }
  const names = new Set<string>();
  form.domains.forEach((domain, i) => {
    const name = domain.name.trim();
    if (!name) issues.push({ path: ['domains', i, 'name'], message: 'Enter a name.' });
    else if (!DOMAIN_NAME.test(name)) {
      issues.push({ path: ['domains', i, 'name'], message: "Use lowercase letters, digits and '-' only." });
    } else if (names.has(name)) issues.push({ path: ['domains', i, 'name'], message: 'This topic is listed twice.' });
    names.add(name);
  });

  form.rules.forEach((rule, i) => {
    if (conditionCount(rule) === 0) {
      issues.push({ path: ['rules', i, 'conditions'], message: 'Give the rule at least one condition.' });
    }
    if (rule.tokens_over !== null && (!Number.isInteger(rule.tokens_over) || rule.tokens_over < 0)) {
      issues.push({ path: ['rules', i, 'tokens_over'], message: 'Use a whole number, 0 or more.' });
    }
    if (rule.prefer.length === 0) {
      issues.push({ path: ['rules', i, 'prefer'], message: 'Give the rule at least one preference.' });
    }
    checkPairs(issues, ['rules', i, 'hints'], rule.hints);
    checkPairs(issues, ['rules', i, 'prefer'], rule.prefer);
  });
  return issues;
}

export interface PreviewDomain {
  name: string;
  /** Whether the setting describes it, which is what the classifier is given. */
  described: boolean;
  isDefault: boolean;
  /** Ready models that cover it, with their ready deployments. */
  models: { name: string; deployments: number }[];
}

export type ClassifierState = 'none' | 'missing' | 'unsupported' | 'not-ready' | 'ready';

export interface RoutingPreview {
  domains: PreviewDomain[];
  classifier: ClassifierState;
  /** Ready models `auto` may pick for chat. */
  readyModels: number;
  /** Ready models that name at least one topic; without any, topics change nothing. */
  readyWithTopics: number;
  /** Models `auto` may pick that name no topic, so they count as the default one. */
  withoutTopics: string[];
  /** Topics models name that the list lacks, so the classifier gets no description of them. */
  unlisted: { name: string; models: string[] }[];
  /** Per rule: whether no ready model has the labels it prefers. */
  unmatchedRules: boolean[];
}

const labelMap = (model: Model): Record<string, string> =>
  Object.fromEntries(
    Object.entries(model.labels ?? {}).map(([k, v]) => [normalizeKey(k), v.trim().toLowerCase()]),
  );

/**
 * What `auto` would do with the current form values and the models as deployed. Only models that
 * serve chat and are eligible for auto take part, as in the gateway.
 */
export function previewRouting(
  form: SemanticForm,
  models: readonly Model[],
  deployments: readonly Deployment[],
): RoutingPreview {
  const readyCount = new Map<string, number>();
  for (const d of deployments) {
    if (d.state === 'ready') readyCount.set(d.model_id, (readyCount.get(d.model_id) ?? 0) + 1);
  }
  const eligible = models.filter((m) => m.auto && capabilitiesOf(m).includes('chat'));
  const ready = eligible.filter((m) => readyCount.has(m.id));
  const fallback = form.default_domain.trim().toLowerCase() || DEFAULTS.default_domain;
  const domainsOf = (m: Model): string[] => {
    const own = effectiveDomains(labelMap(m).domains);
    return own.length > 0 ? own : [fallback];
  };

  const described = new Set(form.domains.map((d) => d.name.trim()).filter(Boolean));
  const names = [...described];
  if (!names.includes(fallback)) names.push(fallback);
  for (const m of ready) for (const d of domainsOf(m)) if (!names.includes(d)) names.push(d);

  const domains: PreviewDomain[] = names.map((name) => ({
    name,
    described: described.has(name),
    isDefault: name === fallback,
    models: ready
      .filter((m) => domainsOf(m).includes(name))
      .map((m) => ({ name: m.name, deployments: readyCount.get(m.id) ?? 0 })),
  }));

  const found = models.find((m) => m.name === form.classifier);
  let classifier: ClassifierState = 'ready';
  if (!form.classifier) classifier = 'none';
  else if (!found) classifier = 'missing';
  else if (!capabilitiesOf(found).includes('decisions')) classifier = 'unsupported';
  else if (!readyCount.has(found.id)) classifier = 'not-ready';

  const hasTopics = (m: Model) => effectiveDomains(labelMap(m).domains).length > 0;
  const unlisted = new Map<string, string[]>();
  for (const m of eligible) {
    for (const d of effectiveDomains(labelMap(m).domains)) {
      if (!described.has(d)) unlisted.set(d, [...(unlisted.get(d) ?? []), m.name]);
    }
  }

  const unmatchedRules = form.rules.map((rule) => {
    const wanted = rule.prefer
      .map((p) => [normalizeKey(p.key), p.value.trim().toLowerCase()] as const)
      .filter(([key]) => key !== '');
    // Without any ready model every rule would be unmatched, which says nothing about the rule.
    if (wanted.length === 0 || ready.length === 0) return false;
    return !ready.some((m) => {
      const labels = labelMap(m);
      return wanted.every(([key, value]) => labels[key] === value);
    });
  });

  return {
    domains,
    classifier,
    readyModels: ready.length,
    readyWithTopics: ready.filter(hasTopics).length,
    withoutTopics: eligible.filter((m) => !hasTopics(m)).map((m) => m.name),
    unlisted: [...unlisted].map(([name, names]) => ({ name, models: names })),
    unmatchedRules,
  };
}
