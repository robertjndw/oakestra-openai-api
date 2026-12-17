import { describe, expect, it } from 'vitest';

import {
  buildLabels,
  cleanDomains,
  effectiveDomains,
  labelFields,
  validateLabels,
} from './model-labels';

describe('labelFields', () => {
  it('splits the special labels from the rest', () => {
    expect(labelFields({ domains: 'code, math', tier: 'small', speed: 'fast' })).toEqual({
      domains: ['code', 'math'],
      tier: 'small',
      speed: 'fast',
      others: [],
    });
  });

  it('reads keys the way the strategy does', () => {
    const fields = labelFields({ ' Domains ': 'Code', TIER: 'large' });
    expect(fields.domains).toEqual(['Code']);
    expect(fields.tier).toBe('large');
    expect(fields.others).toEqual([]);
  });

  it('copes with a model that has no labels', () => {
    expect(labelFields(undefined)).toEqual({ domains: [], tier: '', speed: '', others: [] });
  });
});

describe('buildLabels', () => {
  const stored = { domains: 'Code, math ', tier: 'XL', ' Speed ': ' Fast', team: 'a' };

  it('returns untouched labels byte for byte', () => {
    expect(buildLabels(stored, labelFields(stored))).toEqual(stored);
  });

  it('changes only what was edited', () => {
    const fields = labelFields(stored);
    fields.domains = [...fields.domains, 'Legal'];
    const out = buildLabels(stored, fields);
    expect(out).toEqual({ ...stored, domains: 'code,math,legal' });
    expect(out.tier).toBe('XL');
  });

  it('writes a changed tier and drops a cleared one', () => {
    const fields = labelFields(stored);
    expect(buildLabels(stored, { ...fields, tier: 'small' }).tier).toBe('small');
    expect('tier' in buildLabels(stored, { ...fields, tier: '' })).toBe(false);
  });

  it('writes a changed speed and drops a cleared one', () => {
    const fields = labelFields(stored);
    expect(buildLabels(stored, { ...fields, speed: 'slow' })).toEqual({
      domains: 'Code, math ',
      tier: 'XL',
      speed: 'slow',
      team: 'a',
    });
    expect(buildLabels({ speed: 'fast' }, { ...labelFields({ speed: 'fast' }), speed: '' })).toEqual({});
  });

  it('removes the domains label when the list is emptied', () => {
    expect('domains' in buildLabels(stored, { ...labelFields(stored), domains: [] })).toBe(false);
  });

  it('trims new and edited pairs only', () => {
    const fields = labelFields({ team: 'a' });
    fields.others = [
      { key: 'team', value: 'b ' },
      { key: ' env ', value: ' prod ' },
    ];
    expect(buildLabels({ team: 'a' }, fields)).toEqual({ team: 'b', env: 'prod' });
  });

  it('builds labels for a model that had none', () => {
    const fields = labelFields(undefined);
    fields.domains = ['code'];
    expect(buildLabels(undefined, fields)).toEqual({ domains: 'code' });
  });
});

describe('validateLabels', () => {
  it('refuses empty, duplicate and reserved keys', () => {
    const fields = labelFields({});
    fields.others = [
      { key: '', value: 'x' },
      { key: 'Region', value: 'a' },
      { key: ' region', value: 'b' },
      { key: 'Tier', value: 'c' },
      { key: 'speed', value: 'd' },
    ];
    expect(validateLabels({}, fields).map((i) => [i.path.join('.'), i.message])).toEqual([
      ['others.0.key', 'Enter a key.'],
      ['others.2.key', 'This key is used twice.'],
      ['others.3.key', 'Set this under Size.'],
      ['others.4.key', 'Set this under Speed.'],
    ]);
  });

  it('checks domain names only once the user changed them', () => {
    const stored = { domains: 'Code Gen' };
    expect(validateLabels(stored, labelFields(stored))).toEqual([]);
    const edited = labelFields(stored);
    edited.domains = ['Code Gen', 'x'];
    expect(validateLabels(stored, edited)).toHaveLength(1);
  });
});

describe('domain helpers', () => {
  it('reads valid names, lowercased and once', () => {
    expect(effectiveDomains('Code, code, bad name, math')).toEqual(['code', 'math']);
    expect(effectiveDomains(undefined)).toEqual([]);
  });

  it('cleans typed names', () => {
    expect(cleanDomains([' Code ', 'code', ''])).toEqual(['code']);
  });
});
