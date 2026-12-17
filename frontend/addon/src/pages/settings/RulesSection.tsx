import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Field,
  FieldError,
  FieldLabel,
  FormSection,
  InlineCode,
  ToggleGroup,
  ToggleGroupItem,
} from '@oakestra/ui';
import { PresetField, SegmentedField } from '@oakestra/ui/form';
import { ArrowDownIcon, ArrowUpIcon, ChevronDownIcon, PlusIcon, Trash2Icon } from 'lucide-react';
import { useId, useState } from 'react';
import { get, useController, useFieldArray, useFormContext, useFormState, useWatch } from 'react-hook-form';

import { PairsField, TagsField } from '../../components/label-fields';
import { normalizeKey } from '../../model-labels';
import {
  conditionCount,
  emptyRule,
  type Pair,
  RULE_TEMPLATES,
  type RuleForm,
  ruleSentence,
  type SemanticForm,
} from '../../semantic-routing';
import { groupTokens, parseTokens } from '../../tokens';
import { errorMessage } from './form-error';
import { useRoutingPreview } from './useRoutingPreview';

export function RulesSection() {
  const { control } = useFormContext<SemanticForm>();
  const { fields, append, remove, move } = useFieldArray({ control, name: 'rules' });
  const preview = useRoutingPreview();
  return (
    <FormSection
      id="semantic-rules"
      title="Rules (optional)"
      layout="stack"
      description="Use these to steer certain requests, for example long prompts to fast models. The topic still comes first. If several rules apply, the top one wins."
    >
      {fields.length > 0 ? (
        <ol aria-label="Rules" className="oai:flex oai:flex-col oai:divide-y oai:rounded-lg oai:border">
          {fields.map((field, index) => (
            <RuleItem
              key={field.id}
              index={index}
              last={index === fields.length - 1}
              unmatched={preview?.unmatchedRules[index] ?? false}
              onMove={(to) => move(index, to)}
              onRemove={() => remove(index)}
            />
          ))}
        </ol>
      ) : null}
      <div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="outline" size="sm">
              <PlusIcon aria-hidden /> Add rule
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            {RULE_TEMPLATES.map((template) => (
              <DropdownMenuItem key={template.label} onSelect={() => append(template.rule())}>
                {template.label}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => append(emptyRule())}>Empty rule</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </FormSection>
  );
}

/** One rule: a sentence while closed, its fields while open. */
function RuleItem({
  index,
  last,
  unmatched,
  onMove,
  onRemove,
}: {
  index: number;
  last: boolean;
  unmatched: boolean;
  onMove: (to: number) => void;
  onRemove: () => void;
}) {
  const id = useId();
  const { control } = useFormContext<SemanticForm>();
  const { errors } = useFormState({ control, name: 'rules' });
  const rule = useWatch({ control, name: `rules.${index}` }) as RuleForm | undefined;
  const ruleErrors: unknown = get(errors, `rules.${index}`);
  // No condition means it was just added empty, so open it for editing.
  const [chosenOpen, setOpen] = useState(() => !rule || conditionCount(rule) === 0);
  // Otherwise a failed save would complain about a field that is folded away.
  const open = chosenOpen || ruleErrors !== undefined;
  const conditionError = errorMessage(get(errors, `rules.${index}.conditions`));
  // Removing a rule renders once more with the index already gone.
  if (!rule) return null;
  const number = index + 1;

  return (
    <li aria-label={`Rule ${number}`}>
      <div className="oai:flex oai:items-start oai:gap-1 oai:p-2">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={`${id}-fields`}
          onClick={() => setOpen(!open)}
          className="oai:flex oai:min-w-0 oai:flex-1 oai:cursor-pointer oai:items-start oai:gap-2 oai:rounded-md oai:px-2 oai:py-1.5 oai:text-left oai:text-sm oai:hover:bg-foreground/5 oai:focus-visible:outline-2 oai:focus-visible:outline-ring"
        >
          <ChevronDownIcon
            aria-hidden
            className={`oai:mt-0.5 oai:size-4 oai:shrink-0 oai:text-muted-foreground oai:transition-transform ${open ? '' : 'oai:-rotate-90'}`}
          />
          <span className="oai:min-w-0 oai:break-words">
            {ruleSentence(rule)}
            {unmatched ? (
              <span className="oai:block oai:text-muted-foreground">
                No effect yet: no ready model has these labels.
              </span>
            ) : null}
          </span>
        </button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={`Move rule ${number} up`}
          disabled={index === 0}
          onClick={() => onMove(index - 1)}
        >
          <ArrowUpIcon aria-hidden />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={`Move rule ${number} down`}
          disabled={last}
          onClick={() => onMove(index + 1)}
        >
          <ArrowDownIcon aria-hidden />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={`Remove rule ${number}`}
          onClick={onRemove}
        >
          <Trash2Icon aria-hidden />
        </Button>
      </div>
      <div
        id={`${id}-fields`}
        hidden={!open}
        className={open ? 'oai:flex oai:flex-col oai:gap-6 oai:px-4 oai:pt-2 oai:pb-5' : undefined}
      >
        <FormSection
          title="If"
          variant="plain"
          layout="stack"
          description="Every condition you set has to match."
        >
          <PresetField
            name={`rules.${index}.tokens_over`}
            label="Prompt longer than"
            layout="stack"
            unit="tokens"
            presets={[
              { value: null, label: 'Any length' },
              { value: 2000, label: '2K' },
              { value: 8000, label: '8K' },
              { value: 32000, label: '32K' },
            ]}
            parse={parseTokens}
            format={groupTokens}
            placeholder="16,000"
          />
          <SegmentedField
            name={`rules.${index}.tools`}
            label="Uses tools"
            layout="stack"
            options={[
              { value: 'any', label: 'Either' },
              { value: 'yes', label: 'Yes' },
              { value: 'no', label: 'No' },
            ]}
          />
          <TagsField
            name={`rules.${index}.keywords`}
            label="Mentions any of"
            placeholder="urgent, asap"
            description="Whole words in the newest message. Press Enter or a comma after each."
          />
          <PairsField
            name={`rules.${index}.hints`}
            label="Sent by the client"
            itemLabel="hint"
            keyPlaceholder="priority"
            valuePlaceholder="low"
            description={
              <>
                An <InlineCode>X-OOA-Priority: low</InlineCode> header, or the same in the
                request&apos;s <InlineCode>metadata</InlineCode>.
              </>
            }
          />
          {conditionError ? <FieldError>{conditionError}</FieldError> : null}
        </FormSection>
        <FormSection
          title="Prefer"
          variant="plain"
          layout="stack"
          description="Uses the speed and size set on the model. Measured speed is ignored here."
        >
          <PreferFields name={`rules.${index}.prefer`} />
        </FormSection>
      </div>
    </li>
  );
}

const KNOWN = [
  {
    key: 'speed',
    label: 'Speed',
    options: [
      { value: 'fast', label: 'Fast' },
      { value: 'slow', label: 'Slow' },
    ],
  },
  {
    key: 'tier',
    label: 'Size',
    options: [
      { value: 'small', label: 'Small' },
      { value: 'large', label: 'Large' },
    ],
  },
] as const;

const ANY = 'any';

/**
 * The label selector: size and speed as choices, anything else as key and value. All of them are
 * one list in the form, so a pair the choices cannot show (tier=medium) stays visible as a row.
 */
function PreferFields({ name }: { name: `rules.${number}.prefer` }) {
  const id = useId();
  const { control } = useFormContext<SemanticForm>();
  const { field } = useController({ control, name });
  const pairs: Pair[] = field.value;

  const shown = KNOWN.map((known) => {
    const index = pairs.findIndex((p) => normalizeKey(p.key) === known.key);
    const value = pairs[index]?.value.trim().toLowerCase();
    return known.options.some((o) => o.value === value) ? { index, value } : { index: -1, value: ANY };
  });

  const choose = (key: string, value: string) => {
    const others = pairs.filter((p) => normalizeKey(p.key) !== key);
    field.onChange(value === ANY ? others : [...others, { key, value }]);
  };

  return (
    <>
      {KNOWN.map((known, i) => (
        <Field key={known.key} className="oai:gap-1.5">
          <FieldLabel id={`${id}-${known.key}`}>{known.label}</FieldLabel>
          <ToggleGroup
            type="single"
            variant="outline"
            aria-labelledby={`${id}-${known.key}`}
            value={shown[i]?.value ?? ANY}
            // Radix reports '' when the pressed item is clicked again; one is always chosen here.
            onValueChange={(next) => next && choose(known.key, next)}
          >
            <ToggleGroupItem value={ANY} className="oai:flex-none oai:px-3">
              Any
            </ToggleGroupItem>
            {known.options.map((option) => (
              <ToggleGroupItem key={option.value} value={option.value} className="oai:flex-none oai:px-3">
                {option.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </Field>
      ))}
      <PairsField
        name={name}
        label="Other labels"
        itemLabel="label"
        keyPlaceholder="region"
        valuePlaceholder="eu"
        isHidden={(index) => shown.some((s) => s.index === index)}
      />
    </>
  );
}
