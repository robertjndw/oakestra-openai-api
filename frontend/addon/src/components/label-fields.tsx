import { Badge, Button, Field, FieldDescription, FieldError, FieldLabel, Input } from '@oakestra/ui';
import { PlusIcon, XIcon } from 'lucide-react';
import { useId, useState } from 'react';
import { get, useController, useFormContext, useFormState } from 'react-hook-form';

import type { Pair } from '../semantic-routing';

interface Shell {
  name: string;
  label: string;
  description?: React.ReactNode;
}

const message = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string'
    ? error.message
    : undefined;

/**
 * A list of short names as chips, typed in one at a time (Enter or comma). Suggestions are
 * offered but any name may be entered; the schema decides which are valid.
 */
export function TagsField({
  name,
  label,
  description,
  suggestions = [],
  placeholder,
  normalize = (tag) => tag.trim(),
}: Shell & {
  suggestions?: readonly string[];
  placeholder?: string;
  normalize?: (tag: string) => string;
}) {
  const id = useId();
  const { control } = useFormContext();
  const { field, fieldState } = useController({ name, control });
  const [draft, setDraft] = useState('');
  const tags: string[] = Array.isArray(field.value) ? (field.value as string[]) : [];
  const error = message(fieldState.error);

  function commit(raw: string) {
    const next = raw
      .split(',')
      .map(normalize)
      .filter((tag) => tag && !tags.includes(tag));
    setDraft('');
    if (next.length > 0) field.onChange([...tags, ...new Set(next)]);
  }

  return (
    <Field data-invalid={!!error || undefined} className="oai:gap-1.5">
      <FieldLabel htmlFor={`${id}-input`}>{label}</FieldLabel>
      <div className="oai:flex oai:flex-wrap oai:items-center oai:gap-1.5">
        {tags.map((tag) => (
          <Badge key={tag} variant="secondary" className="oai:gap-1 oai:pr-1">
            {tag}
            <button
              type="button"
              aria-label={`Remove ${tag}`}
              className="oai:rounded-sm oai:p-0.5 oai:hover:bg-foreground/10"
              onClick={() => field.onChange(tags.filter((t) => t !== tag))}
            >
              <XIcon aria-hidden className="oai:size-3" />
            </button>
          </Badge>
        ))}
      </div>
      <Input
        id={`${id}-input`}
        value={draft}
        list={`${id}-suggestions`}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={!!error || undefined}
        aria-describedby={`${id}-hint`}
        onChange={(event) => {
          const value = event.target.value;
          // A comma ends a name, so pasting "code,math" works too.
          if (value.includes(',')) commit(value);
          else setDraft(value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            // Enter adds the name; it must not submit the surrounding form.
            event.preventDefault();
            commit(draft);
          } else if (event.key === 'Backspace' && !draft && tags.length > 0) {
            field.onChange(tags.slice(0, -1));
          }
        }}
        onBlur={() => {
          commit(draft);
          field.onBlur();
        }}
      />
      <datalist id={`${id}-suggestions`}>
        {suggestions
          .filter((s) => !tags.includes(s))
          .map((s) => (
            <option key={s} value={s} />
          ))}
      </datalist>
      {error ? (
        <FieldError id={`${id}-hint`}>{error}</FieldError>
      ) : description ? (
        <FieldDescription id={`${id}-hint`}>{description}</FieldDescription>
      ) : (
        <span id={`${id}-hint`} hidden />
      )}
    </Field>
  );
}

/** Key/value rows. A row-level error sits under its row, a list-level one under the list. */
export function PairsField({
  name,
  label,
  description,
  itemLabel,
  keyPlaceholder = 'key',
  valuePlaceholder = 'value',
  isHidden = () => false,
}: Shell & {
  itemLabel: string;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
  /** Pairs another control already shows. They stay in the value and keep their index for errors. */
  isHidden?: (index: number) => boolean;
}) {
  const id = useId();
  const { control } = useFormContext();
  const { field } = useController({ name, control });
  const { errors } = useFormState({ control, name });
  const pairs: Pair[] = Array.isArray(field.value) ? (field.value as Pair[]) : [];
  const listError = message(get(errors, name));

  const update = (index: number, change: Partial<Pair>) =>
    field.onChange(pairs.map((p, i) => (i === index ? { ...p, ...change } : p)));

  return (
    <Field data-invalid={!!listError || undefined} className="oai:gap-1.5">
      <FieldLabel id={`${id}-label`}>{label}</FieldLabel>
      <div role="group" aria-labelledby={`${id}-label`} className="oai:flex oai:flex-col oai:gap-2">
        {pairs.map((pair, index) => {
          if (isHidden(index)) return null;
          const position = pairs.slice(0, index).filter((_, i) => !isHidden(i)).length + 1;
          const rowError = message(get(errors, `${name}.${index}.key`));
          return (
            // Rows have no identity of their own; every input is controlled, so removing a row
            // by index shows the right values.
            <div key={index} className="oai:flex oai:flex-col oai:gap-1">
              <div className="oai:flex oai:items-center oai:gap-2">
                <Input
                  aria-label={`${itemLabel} ${position} key`}
                  aria-invalid={!!rowError || undefined}
                  value={pair.key}
                  placeholder={keyPlaceholder}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => update(index, { key: event.target.value })}
                />
                <Input
                  aria-label={`${itemLabel} ${position} value`}
                  value={pair.value}
                  placeholder={valuePlaceholder}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => update(index, { value: event.target.value })}
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Remove ${itemLabel} ${position}`}
                  onClick={() => field.onChange(pairs.filter((_, i) => i !== index))}
                >
                  <XIcon aria-hidden />
                </Button>
              </div>
              {rowError ? <FieldError>{rowError}</FieldError> : null}
            </div>
          );
        })}
        <div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => field.onChange([...pairs, { key: '', value: '' }])}
          >
            <PlusIcon aria-hidden /> Add {itemLabel}
          </Button>
        </div>
      </div>
      {listError ? <FieldError>{listError}</FieldError> : null}
      {description ? <FieldDescription>{description}</FieldDescription> : null}
    </Field>
  );
}
