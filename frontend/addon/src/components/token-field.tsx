import {
  Button,
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
  SettingRow,
} from '@oakestra/ui';
import { useId } from 'react';
import { useController, useFormContext } from 'react-hook-form';

import { formatCount } from '../lib';
import { groupTokens, parseTokens } from '../tokens';
import { TokenInput } from './token-input';

interface TokenFieldProps {
  /** Path of the amount in the form. The value is the text as typed: "1,500,000", "500k". */
  name: string;
  label: string;
  /** What the amount means, under the field. The error takes its place while there is one. */
  hint: React.ReactNode;
  /**
   * `row` inside a `SettingsForm`, `stack` in a dialog. Passed explicitly because the form's own
   * layout context is internal to @oakestra/ui.
   */
  layout: 'row' | 'stack';
  /** Amounts offered as one-click buttons. */
  presets?: readonly number[];
  /** Read after the input: "tokens". */
  unit?: string;
  disabled?: boolean;
}

/**
 * A token amount bound to the surrounding `useSchemaForm` form. @oakestra/ui has no way to build
 * a custom bound field (its field shell is not exported), so this wires `useController` to a
 * `SettingRow` or a `Field` the way its own fields do.
 */
export function TokenField({
  name,
  label,
  hint,
  layout,
  presets = [],
  unit,
  disabled,
}: TokenFieldProps) {
  const id = useId();
  const { control } = useFormContext();
  const { field, fieldState } = useController({ name, control });
  const value = typeof field.value === 'string' ? field.value : '';
  const error = fieldState.error?.message;
  const parsed = parseTokens(value);

  const input = (props: { id: string; 'aria-describedby'?: string; 'aria-invalid'?: boolean }) => (
    <div className="oai:flex oai:flex-wrap oai:items-center oai:gap-2">
      <TokenInput
        ref={field.ref}
        id={props.id}
        aria-describedby={props['aria-describedby']}
        aria-invalid={props['aria-invalid']}
        name={field.name}
        placeholder="1,000,000"
        className="oai:w-36"
        value={value}
        onValueChange={field.onChange}
        onBlur={field.onBlur}
        disabled={disabled}
      />
      {unit ? <span className="oai:text-sm oai:text-muted-foreground">{unit}</span> : null}
      {presets.length > 0 ? (
        <div className="oai:flex oai:gap-1.5" role="group" aria-label="Quick picks">
          {presets.map((n) => (
            <Button
              key={n}
              type="button"
              variant={parsed === n ? 'secondary' : 'outline'}
              size="xs"
              aria-pressed={parsed === n}
              aria-label={`${groupTokens(n)} tokens`}
              className="oai:tabular-nums"
              onClick={() => field.onChange(groupTokens(n))}
              disabled={disabled}
            >
              {formatCount(n)}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );

  if (layout === 'row') {
    return (
      <SettingRow
        id={`${id}-tokens`}
        label={label}
        description={<span aria-live="polite">{hint}</span>}
        error={error}
        control="below"
        dirty={fieldState.isDirty}
        disabled={disabled}
      >
        {(props) => input(props)}
      </SettingRow>
    );
  }

  const controlId = `${id}-tokens`;
  const describedBy = error ? `${controlId}-error` : `${controlId}-hint`;
  return (
    <Field data-invalid={fieldState.invalid || undefined}>
      <FieldLabel htmlFor={controlId}>{label}</FieldLabel>
      {input({ id: controlId, 'aria-describedby': describedBy, 'aria-invalid': fieldState.invalid })}
      {error ? (
        <FieldError id={`${controlId}-error`}>{error}</FieldError>
      ) : (
        <FieldDescription id={`${controlId}-hint`} aria-live="polite">
          {hint}
        </FieldDescription>
      )}
    </Field>
  );
}
