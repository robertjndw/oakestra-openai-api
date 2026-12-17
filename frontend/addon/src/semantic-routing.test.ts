import { describe, expect, it } from 'vitest';

import { deployment, model } from '../test/backend';
import {
  COMMON_TOPICS,
  DEFAULTS,
  RULE_TEMPLATES,
  ruleSentence,
  STEPS,
  buildSemanticConfig,
  emptyRule,
  MAX_DOMAINS,
  parseSemanticConfig,
  previewRouting,
  schedulerConfigFor,
  validateSemantic,
} from './semantic-routing';
import type { Deployment, Model } from './types';

const chatModel = (name: string, labels: Record<string, string> = {}, extra: Partial<Model> = {}): Model => ({
  ...model,
  id: `id-${name}`,
  name,
  labels,
  ...extra,
});
const ready = (m: Model, count = 1): Deployment[] =>
  Array.from({ length: count }, (_, i) => ({
    ...deployment,
    id: `${m.id}-${i}`,
    model_id: m.id,
    model_name: m.name,
    state: 'ready' as const,
    error: '',
  }));

describe('parseSemanticConfig', () => {
  it('uses the defaults for an empty or foreign config', () => {
    for (const config of [null, undefined, {}, 'x', [1], { k: 1 }]) {
      expect(parseSemanticConfig(config)).toEqual({
        classifier: '',
        default_domain: 'general',
        min_probability: 0.5,
        switch_probability: 0.8,
        max_inflight: 8,
        classify_timeout_ms: 1000,
        classify_chars: 2000,
        domains: [],
        rules: [],
      });
    }
  });

  it('survives malformed fields', () => {
    const form = parseSemanticConfig({
      classifier: 5,
      max_inflight: 'many',
      domains: ['a'],
      rules: [null, 'x', { when: { keywords: [1, 'a'], hint: { n: 3 }, tools: 'yes' }, prefer: [] }],
    });
    expect(form.classifier).toBe('');
    expect(form.max_inflight).toBe(8);
    expect(form.domains).toEqual([]);
    expect(form.rules).toHaveLength(3);
    expect(form.rules[2]).toMatchObject({ keywords: ['a'], hints: [{ key: 'n', value: '3' }], tools: 'any' });
  });

  it('round trips what the backend would store', () => {
    const config = {
      classifier: 'clef-flash',
      default_domain: 'general',
      min_probability: 0.6,
      switch_probability: 0.9,
      max_inflight: 0,
      classify_timeout_ms: 500,
      classify_chars: 3000,
      domains: { code: 'programming', general: 'everything else' },
      rules: [
        { when: { tokens_over: 4000, tools: false, hint: { priority: 'low' }, keywords: ['asap'] }, prefer: { speed: 'fast' } },
        { when: { tools: true }, prefer: { tier: 'large' } },
      ],
    };
    expect(buildSemanticConfig(parseSemanticConfig(config))).toEqual(config);
  });
});

describe('buildSemanticConfig', () => {
  it('leaves empty conditions out and trims', () => {
    const form = parseSemanticConfig({});
    form.domains = [{ name: ' code ', description: ' x ' }];
    form.rules = [{ ...emptyRule(), keywords: [' urgent ', ''], prefer: [{ key: ' speed', value: 'fast ' }] }];
    expect(buildSemanticConfig(form)).toMatchObject({
      domains: { code: 'x' },
      rules: [{ when: { keywords: ['urgent'] }, prefer: { speed: 'fast' } }],
    });
  });
});

describe('schedulerConfigFor', () => {
  const semantic = parseSemanticConfig({});
  it('sends each strategy only its own config', () => {
    expect(schedulerConfigFor('least-inflight', semantic, { strategy: 'semantic', config: {} })).toBeNull();
    expect(schedulerConfigFor('custom', semantic, { strategy: 'semantic', config: {} })).toBeNull();
    expect(schedulerConfigFor('semantic', semantic, { strategy: 'custom', config: { k: 1 } })).toMatchObject({
      default_domain: 'general',
    });
  });

  it('keeps the stored config of a custom strategy that was already selected', () => {
    expect(schedulerConfigFor('custom', semantic, { strategy: 'custom', config: { k: 1 } })).toEqual({ k: 1 });
    expect(schedulerConfigFor('custom', semantic, { strategy: 'custom', config: undefined })).toBeNull();
    expect(schedulerConfigFor('least-inflight', semantic, { strategy: 'least-inflight', config: { k: 1 } })).toBeNull();
  });
});

describe('validateSemantic', () => {
  const valid = () => parseSemanticConfig({});
  const paths = (form: ReturnType<typeof valid>) => validateSemantic(form).map((i) => i.path.join('.'));

  it('accepts the defaults', () => {
    expect(validateSemantic(valid())).toEqual([]);
  });

  it('checks the ranges', () => {
    const form = valid();
    form.min_probability = 1.5;
    form.switch_probability = null;
    form.max_inflight = -1;
    form.classify_timeout_ms = 2000;
    form.classify_chars = 50;
    expect(paths(form)).toEqual([
      'min_probability',
      'switch_probability',
      'max_inflight',
      'classify_timeout_ms',
      'classify_chars',
    ]);
  });

  it('checks domain names', () => {
    const form = valid();
    form.default_domain = 'Bad Name';
    form.domains = [
      { name: 'code', description: '' },
      { name: 'code', description: '' },
      { name: 'Legal', description: '' },
      { name: '', description: '' },
    ];
    expect(paths(form)).toEqual(['default_domain', 'domains.1.name', 'domains.2.name', 'domains.3.name']);
  });

  it('allows 26 domains and refuses 27', () => {
    const form = valid();
    form.domains = Array.from({ length: MAX_DOMAINS }, (_, i) => ({ name: `d${i}`, description: '' }));
    expect(validateSemantic(form)).toEqual([]);
    form.domains.push({ name: 'extra', description: '' });
    expect(paths(form)).toEqual(['domains']);
  });

  it('wants a condition and a preference in every rule', () => {
    const form = valid();
    form.rules = [emptyRule(), { ...emptyRule(), keywords: [' '], prefer: [{ key: 'a', value: 'b' }] }];
    expect(paths(form)).toEqual(['rules.0.conditions', 'rules.0.prefer', 'rules.1.conditions']);
    form.rules = [
      {
        ...emptyRule(),
        tools: 'yes',
        prefer: [
          { key: 'a', value: '1' },
          { key: 'A', value: '2' },
          { key: '', value: '3' },
        ],
      },
    ];
    expect(paths(form)).toEqual(['rules.0.prefer.1.key', 'rules.0.prefer.2.key']);
  });
});

describe('previewRouting', () => {
  const form = (config: unknown) => parseSemanticConfig(config);
  const described = { domains: { code: 'programming', general: 'everything else' }, classifier: 'clef' };

  it('lists the ready models of each domain', () => {
    const coder = chatModel('coder', { domains: 'code' });
    const general = chatModel('general-7b');
    const preview = previewRouting(form(described), [coder, general], [...ready(coder, 2), ...ready(general)]);
    expect(preview.domains).toEqual([
      { name: 'code', described: true, isDefault: false, models: [{ name: 'coder', deployments: 2 }] },
      { name: 'general', described: true, isDefault: true, models: [{ name: 'general-7b', deployments: 1 }] },
    ]);
  });

  it('finds topics without a ready model, unlisted ones and models without topics', () => {
    const coder = chatModel('coder', { domains: 'code' });
    const legal = chatModel('saul', { domains: 'legal' });
    const plain = chatModel('plain');
    const preview = previewRouting(form(described), [coder, legal, plain], [...ready(coder), ...ready(legal)]);
    expect(preview.domains.find((d) => d.name === 'general')?.models).toEqual([]);
    expect(preview.domains.find((d) => d.name === 'legal')).toMatchObject({ described: false });
    expect(preview.unlisted).toEqual([{ name: 'legal', models: ['saul'] }]);
    expect(preview.withoutTopics).toEqual(['plain']);
    expect(preview).toMatchObject({ readyModels: 2, readyWithTopics: 2 });
  });

  it('checks the classifier', () => {
    const coder = chatModel('coder', { domains: 'code' });
    const deployments = ready(coder);
    const state = (classifier: string, models: Model[], d = deployments) =>
      previewRouting(form({ ...described, classifier }), models, d).classifier;

    expect(state('', [coder])).toBe('none');
    expect(state('ghost', [coder])).toBe('missing');
    expect(state('coder', [coder])).toBe('unsupported');
    const clef = chatModel('clef', {}, { capabilities: ['decisions'], auto: false });
    expect(state('clef', [coder, clef])).toBe('not-ready');
    expect(state('clef', [coder, clef], [...deployments, ...ready(clef)])).toBe('ready');
  });

  it('finds a rule no ready model matches, comparing labels like the strategy', () => {
    const fast = chatModel('fast', { domains: 'code', Speed: 'FAST' });
    const rules = [
      { when: { keywords: ['x'] }, prefer: { speed: 'fast' } },
      { when: { keywords: ['y'] }, prefer: { speed: 'fast', tier: 'large' } },
    ];
    const preview = previewRouting(form({ ...described, rules }), [fast], ready(fast));
    expect(preview.unmatchedRules).toEqual([false, true]);
  });

  it('ignores models that do not take part in auto', () => {
    const off = chatModel('off', { domains: 'code' }, { auto: false });
    const embed = chatModel('embed', {}, { capabilities: ['embeddings'] });
    const preview = previewRouting(form(described), [off, embed], [...ready(off), ...ready(embed)]);
    expect(preview.readyModels).toBe(0);
    expect(preview.domains.every((d) => d.models.length === 0)).toBe(true);
  });
});

describe('defaults and wording', () => {
  it('offers the defaults as slider steps and valid topics and rules', () => {
    for (const [name, steps] of Object.entries(STEPS)) {
      expect(steps).toContain(DEFAULTS[name as keyof typeof STEPS]);
    }
    const all = { ...parseSemanticConfig({}), domains: [...COMMON_TOPICS], rules: RULE_TEMPLATES.map((t) => t.rule()) };
    expect(validateSemantic(all)).toEqual([]);
  });

  it('reads a rule as a sentence', () => {
    expect(ruleSentence(emptyRule())).toBe('If ..., prefer ...');
    expect(
      ruleSentence({
        tokens_over: 4000,
        tools: 'no',
        hints: [{ key: 'priority', value: 'low' }],
        keywords: ['urgent', 'asap'],
        prefer: [
          { key: 'tier', value: 'small' },
          { key: 'region', value: 'eu' },
        ],
      }),
    ).toBe(
      'If the prompt is over 4,000 tokens and it uses no tools and it mentions "urgent" or "asap" and priority is "low", prefer small models with region=eu',
    );
  });
});
