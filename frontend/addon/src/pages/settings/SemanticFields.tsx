import { useAddonPath } from '@oakestra/dashboard-sdk';
import { FormSection } from '@oakestra/ui';
import { SelectField, SliderField } from '@oakestra/ui/form';
import { useFormContext } from 'react-hook-form';
import { Link } from 'react-router';

import { useModels } from '../../api';
import { DEFAULTS, type SemanticForm, STEPS } from '../../semantic-routing';
import { groupTokens } from '../../tokens';
import { capabilitiesOf } from '../playground/decision';
import { RulesSection } from './RulesSection';
import { TopicsSection } from './TopicsSection';

/**
 * The semantic strategy's config, in the order you would set it up. Rendered inside the
 * scheduler form.
 */
export function SemanticFields() {
  return (
    <>
      <ClassifierSection />
      <TopicsSection />
      <RulesSection />
      <FineTuningSection />
    </>
  );
}

function ClassifierSection() {
  const models = useModels();
  const addonPath = useAddonPath();
  const { watch } = useFormContext<SemanticForm>();
  const current = watch('classifier');
  const options = (models.data ?? [])
    .filter((m) => capabilitiesOf(m).includes('decisions'))
    .map((m) => ({ value: m.name, label: m.name }));
  const noneAvailable = models.data !== undefined && options.length === 0;
  // A classifier that is no longer a decision model stays visible, so the page does not quietly
  // show "None" for a setting that is still stored.
  if (current && !options.some((o) => o.value === current) && !models.isPending) {
    const exists = models.data?.some((m) => m.name === current);
    options.push({
      value: current,
      label: exists ? `${current} (does not serve decisions)` : `${current} (not found)`,
    });
  }
  return (
    <FormSection
      id="semantic-classifier"
      title="Classifier"
      description="A small model that reads the newest message and says what it is about, how hard it is and whether speed or quality matters more."
    >
      <SelectField
        name="classifier"
        label="Classifier model"
        description={
          noneAvailable ? (
            <>
              No model serves Decisions yet.{' '}
              <Link to={addonPath('models')} className="oai:underline oai:underline-offset-4">
                Add one on the Models page
              </Link>
              .
            </>
          ) : (
            'Any model that serves Decisions. It needs a GPU: on a CPU it is usually too slow.'
          )
        }
        emptyOption={{ label: 'None' }}
        options={options}
        controlWidth="md"
      />
    </FormSection>
  );
}

const seconds = (ms: number) => `${ms / 1000} s`;
const percent = (value: number) => `${Math.round(value * 100)}%`;
const characters = (value: number) => `${groupTokens(value)} characters`;
const thousands = (value: number) => (value < 1000 ? String(value) : `${value / 1000}K`);
const requests = (value: number) => (value === 0 ? 'No limit' : `${value} requests`);
const reset = (text: string) => `Reset to default (${text})`;

type Tuned = keyof typeof STEPS;

function FineTuningSection() {
  const { watch } = useFormContext<SemanticForm>();
  const names = Object.keys(STEPS) as Tuned[];
  const changed = watch(names).filter((value, i) => value !== DEFAULTS[names[i] as Tuned]).length;
  return (
    <FormSection
      id="semantic-tuning"
      title="Fine-tuning"
      description="When a model counts as busy and how much to trust the classifier. You can usually leave these alone."
      collapsible
      summary={changed === 0 ? 'Defaults' : `${changed} changed`}
    >
      <SliderField
        name="max_inflight"
        label="Busy at"
        description="A deployment with this many requests loses its priority for a topic, so other models can take some."
        steps={STEPS.max_inflight}
        format={requests}
        tick={(value) => (value === 0 ? 'No limit' : String(value))}
        resetTo={DEFAULTS.max_inflight}
        resetLabel={reset(requests(DEFAULTS.max_inflight))}
      />
      <SliderField
        name="min_probability"
        label="Certainty for a new chat"
        description="If the classifier is less certain than this, the default topic is used."
        steps={STEPS.min_probability}
        format={percent}
        resetTo={DEFAULTS.min_probability}
        resetLabel={reset(percent(DEFAULTS.min_probability))}
      />
      <SliderField
        name="switch_probability"
        label="Certainty to change a running chat"
        description="A higher value keeps a chat on the same model, which is faster because the chat so far is cached there."
        steps={STEPS.switch_probability}
        format={percent}
        resetTo={DEFAULTS.switch_probability}
        resetLabel={reset(percent(DEFAULTS.switch_probability))}
      />
      <SliderField
        name="classify_timeout_ms"
        label="Wait for the classifier"
        description="If it takes longer than this, the request is routed without it."
        steps={STEPS.classify_timeout_ms}
        format={seconds}
        resetTo={DEFAULTS.classify_timeout_ms}
        resetLabel={reset(seconds(DEFAULTS.classify_timeout_ms))}
      />
      <SliderField
        name="classify_chars"
        label="Text the classifier reads"
        description="For longer messages it reads the beginning and the end."
        steps={STEPS.classify_chars}
        format={characters}
        tick={thousands}
        resetTo={DEFAULTS.classify_chars}
        resetLabel={reset(characters(DEFAULTS.classify_chars))}
      />
    </FormSection>
  );
}
