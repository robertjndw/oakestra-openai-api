import { Button, FieldError, FormSection, InlineCode, plural } from '@oakestra/ui';
import {
  ListField,
  NumberField,
  SegmentedField,
  SelectField,
  TextField,
} from '@oakestra/ui/form';
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, Trash2Icon, XIcon } from 'lucide-react';
import { get, useFieldArray, useFormContext, useFormState } from 'react-hook-form';

import { useModels } from '../../api';
import { PairsField } from '../../components/label-fields';
import {
  DEFAULTS,
  emptyRule,
  MAX_DOMAINS,
  RANGES,
  type SemanticForm,
} from '../../semantic-routing';
import { capabilitiesOf } from '../playground/decision';

const errorMessage = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
    ? error.message
    : undefined;

/** The semantic strategy's config, one section per topic. Rendered inside the scheduler form. */
export function SemanticFields() {
  return (
    <>
      <ClassifierSection />
      <ThresholdsSection />
      <DomainsSection />
      <RulesSection />
    </>
  );
}

function ClassifierSection() {
  const models = useModels();
  const { watch } = useFormContext<SemanticForm>();
  const current = watch('classifier');
  const options = (models.data ?? [])
    .filter((m) => capabilitiesOf(m).includes('decisions'))
    .map((m) => ({ value: m.name, label: m.name }));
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
      description="A decision model that works out what a request is about, how hard it is and whether speed or quality matters more. Run it on a GPU: on a CPU most calls time out and routing falls back to the remembered or default domain."
    >
      <SelectField
        name="classifier"
        label="Classifier model"
        description="A model that serves Decisions. With None, only the rules and limits apply."
        emptyOption={{ label: 'None' }}
        options={options}
        controlWidth="md"
      />
      <TextField
        name="default_domain"
        label="Default domain"
        mono
        autoComplete="off"
        spellCheck={false}
        description="For models without a Good at label and for new chats the classifier is unsure about."
        resetTo={DEFAULTS.default_domain}
        resetLabel={`Reset to default (${DEFAULTS.default_domain})`}
        controlWidth="sm"
      />
      <NumberField
        name="classify_timeout_ms"
        label="Classifier timeout"
        unit="ms"
        min={RANGES.classify_timeout_ms.min}
        max={RANGES.classify_timeout_ms.max}
        step={50}
        description="Stays below the gateway's 2 second rank budget, so a slow classifier still leaves time to rank."
        resetTo={DEFAULTS.classify_timeout_ms}
        resetLabel={`Reset to default (${DEFAULTS.classify_timeout_ms})`}
      />
      <NumberField
        name="classify_chars"
        label="Prompt length shown"
        unit="chars"
        min={RANGES.classify_chars.min}
        max={RANGES.classify_chars.max}
        step={100}
        description="How much of the newest message the classifier sees. A longer message keeps its first and last halves."
        resetTo={DEFAULTS.classify_chars}
        resetLabel={`Reset to default (${DEFAULTS.classify_chars})`}
      />
    </FormSection>
  );
}

function ThresholdsSection() {
  return (
    <FormSection
      id="semantic-thresholds"
      title="Thresholds"
      description="When to trust the classifier, and when a model counts as busy."
    >
      <NumberField
        name="min_probability"
        label="Minimum probability"
        min={0}
        max={1}
        step={0.05}
        description="Below this, the classifier's answer about a new chat is ignored."
        resetTo={DEFAULTS.min_probability}
        resetLabel={`Reset to default (${DEFAULTS.min_probability})`}
      />
      <NumberField
        name="switch_probability"
        label="Switch probability"
        min={0}
        max={1}
        step={0.05}
        description="A running chat changes domain, difficulty or priority only at this probability or higher, so that it keeps using the engine's prompt cache."
        resetTo={DEFAULTS.switch_probability}
        resetLabel={`Reset to default (${DEFAULTS.switch_probability})`}
      />
      <NumberField
        name="max_inflight"
        label="Requests in flight per deployment"
        min={0}
        step={1}
        description="At this many, a deployment loses its domain preference and other models can take requests too. 0 means no limit."
        resetTo={DEFAULTS.max_inflight}
        resetLabel={`Reset to default (${DEFAULTS.max_inflight})`}
      />
    </FormSection>
  );
}

function DomainsSection() {
  const { control } = useFormContext<SemanticForm>();
  const { fields, append, remove } = useFieldArray({ control, name: 'domains' });
  const { errors } = useFormState({ control, name: 'domains' });
  const listError = errorMessage(get(errors, 'domains'));
  return (
    <FormSection
      id="semantic-domains"
      title="Domains"
      layout="stack"
      description={
        <>
          The topics a request can be about. The classifier reads the descriptions. Assign domains
          to a model under Good at in the model dialog.
        </>
      }
    >
      <div className="oai:flex oai:flex-col oai:gap-3">
        {fields.map((field, index) => (
          <div key={field.id} className="oai:flex oai:items-start oai:gap-2">
            <div className="oai:w-40 oai:shrink-0">
              <TextField
                name={`domains.${index}.name`}
                label={`Domain ${index + 1} name`}
                hideLabel
                layout="stack"
                mono
                placeholder="code"
                autoComplete="off"
                spellCheck={false}
              />
            </div>
            <TextField
              name={`domains.${index}.description`}
              label={`Domain ${index + 1} description`}
              hideLabel
              layout="stack"
              placeholder="programming, debugging, shell commands"
              autoComplete="off"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={`Remove domain ${index + 1}`}
              onClick={() => remove(index)}
            >
              <XIcon aria-hidden />
            </Button>
          </div>
        ))}
        <div className="oai:flex oai:items-center oai:gap-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={fields.length >= MAX_DOMAINS}
            onClick={() => append({ name: '', description: '' })}
          >
            <PlusIcon aria-hidden /> Add domain
          </Button>
          <span className="oai:text-sm oai:text-muted-foreground">
            {plural(fields.length, 'domain')} of {MAX_DOMAINS}
          </span>
        </div>
        {listError ? <FieldError>{listError}</FieldError> : null}
      </div>
    </FormSection>
  );
}

function RulesSection() {
  const { control } = useFormContext<SemanticForm>();
  const { fields, append, remove, move } = useFieldArray({ control, name: 'rules' });
  const { errors } = useFormState({ control, name: 'rules' });
  return (
    <FormSection
      id="semantic-rules"
      title="Rules"
      layout="stack"
      description="Applied in order; earlier rules weigh more. A rule prefers the models whose labels match when all its conditions hold."
    >
      <div className="oai:flex oai:flex-col oai:gap-4">
        {fields.map((field, index) => {
          const conditionError = errorMessage(get(errors, `rules.${index}.conditions`));
          return (
            <fieldset
              key={field.id}
              aria-label={`Rule ${index + 1}`}
              className="oai:flex oai:flex-col oai:gap-4 oai:rounded-lg oai:border oai:p-4"
            >
              <div className="oai:flex oai:items-center oai:justify-between">
                <span className="oai:text-sm oai:font-medium">Rule {index + 1}</span>
                <div className="oai:flex oai:gap-1">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Move rule ${index + 1} up`}
                    disabled={index === 0}
                    onClick={() => move(index, index - 1)}
                  >
                    <ArrowUpIcon aria-hidden />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Move rule ${index + 1} down`}
                    disabled={index === fields.length - 1}
                    onClick={() => move(index, index + 1)}
                  >
                    <ArrowDownIcon aria-hidden />
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Remove rule ${index + 1}`}
                    onClick={() => remove(index)}
                  >
                    <Trash2Icon aria-hidden />
                  </Button>
                </div>
              </div>
              <p className="oai:text-sm oai:text-muted-foreground">
                When all of these hold (leave a condition empty to ignore it):
              </p>
              <NumberField
                name={`rules.${index}.tokens_over`}
                label="Estimated tokens over"
                layout="stack"
                unit="tokens"
                min={0}
                step={1}
              />
              <SegmentedField
                name={`rules.${index}.tools`}
                label="Request declares tools"
                layout="stack"
                options={[
                  { value: 'any', label: 'Either' },
                  { value: 'yes', label: 'Yes' },
                  { value: 'no', label: 'No' },
                ]}
              />
              <PairsField
                name={`rules.${index}.hints`}
                label="Hints"
                itemLabel="hint"
                keyPlaceholder="priority"
                valuePlaceholder="low"
                description={
                  <>
                    Every hint must match: an <InlineCode>X-OOA-&lt;key&gt;</InlineCode> header or
                    a <InlineCode>metadata</InlineCode> entry in the request.
                  </>
                }
              />
              <ListField
                name={`rules.${index}.keywords`}
                label="Keywords"
                layout="stack"
                itemLabel="keyword"
                description="Any of them in the newest user message, case-insensitive, on word boundaries."
              />
              {conditionError ? <FieldError>{conditionError}</FieldError> : null}
              <PairsField
                name={`rules.${index}.prefer`}
                label="Prefer models labelled"
                itemLabel="preference"
                keyPlaceholder="speed"
                valuePlaceholder="fast"
                description="A model matches when it has every listed label with that value."
              />
            </fieldset>
          );
        })}
        <div>
          <Button type="button" variant="outline" size="sm" onClick={() => append(emptyRule())}>
            <PlusIcon aria-hidden /> Add rule
          </Button>
        </div>
      </div>
    </FormSection>
  );
}
