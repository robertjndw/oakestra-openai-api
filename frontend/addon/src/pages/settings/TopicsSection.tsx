import { Badge, Button, FieldError, FormSection } from '@oakestra/ui';
import { SelectField, TextField } from '@oakestra/ui/form';
import { PlusIcon, XIcon } from 'lucide-react';
import { get, useFieldArray, useFormContext, useFormState } from 'react-hook-form';

import {
  COMMON_TOPICS,
  MAX_DOMAINS,
  type PreviewDomain,
  type SemanticForm,
  STARTER_TOPICS,
} from '../../semantic-routing';
import { errorMessage } from './form-error';
import { useRoutingPreview } from './useRoutingPreview';

/** The ready models that get a topic. */
function HandledBy({ topic }: { topic: PreviewDomain | undefined }) {
  if (!topic) return null;
  return (
    <p
      data-testid={`topic-models-${topic.name}`}
      className="oai:flex oai:flex-wrap oai:items-center oai:gap-1.5 oai:text-sm oai:text-muted-foreground"
    >
      {topic.models.length === 0 ? (
        `No ready model. Add ${topic.name} under Good at in a model.`
      ) : (
        <>
          Goes to
          {topic.models.map((m) => (
            <Badge key={m.name} variant="secondary">
              {m.name}
              {m.deployments > 1 ? ` x${m.deployments}` : ''}
            </Badge>
          ))}
        </>
      )}
    </p>
  );
}

export function TopicsSection() {
  const { control, watch } = useFormContext<SemanticForm>();
  const { fields, append, remove } = useFieldArray({ control, name: 'domains' });
  const { errors } = useFormState({ control, name: 'domains' });
  const preview = useRoutingPreview();
  const listError = errorMessage(get(errors, 'domains'));

  const names = watch('domains').map((d) => d.name.trim());
  const fallback = watch('default_domain');
  const listed = [...new Set(names)].filter(Boolean);
  const defaults = listed.map((name) => ({ value: name, label: name }));
  // The stored default stays selectable when the list lacks it, so the field never looks empty.
  if (fallback && !listed.includes(fallback)) {
    defaults.push({ value: fallback, label: `${fallback} (not in the list)` });
  }

  const full = fields.length >= MAX_DOMAINS;
  const unlisted = preview?.unlisted ?? [];
  const common = COMMON_TOPICS.filter(
    (t) => !names.includes(t.name) && !unlisted.some((u) => u.name === t.name),
  );

  return (
    <FormSection
      id="semantic-domains"
      title="Topics"
      layout="stack"
      description="The classifier sorts each request into one of these, using the descriptions. The request then goes to a model that is good at that topic."
    >
      {fields.length === 0 ? (
        <div className="oai:flex oai:flex-col oai:items-start oai:gap-3 oai:rounded-lg oai:border oai:border-dashed oai:p-4">
          <p className="oai:text-sm oai:text-muted-foreground">
            No topics yet. Start with {STARTER_TOPICS.map((t) => t.name).join(', ')} and change them
            as you like.
          </p>
          <Button type="button" variant="outline" size="sm" onClick={() => append([...STARTER_TOPICS])}>
            <PlusIcon aria-hidden /> Add common topics
          </Button>
        </div>
      ) : (
        <ul aria-label="Topics" className="oai:flex oai:flex-col oai:divide-y oai:rounded-lg oai:border">
          {fields.map((field, index) => (
            <li key={field.id} className="oai:flex oai:items-start oai:gap-2 oai:p-3">
              <div className="oai:flex oai:min-w-0 oai:flex-1 oai:flex-col oai:gap-2">
                <div className="oai:flex oai:flex-col oai:gap-2 oai:md:flex-row">
                  <div className="oai:shrink-0 oai:md:w-40">
                    <TextField
                      name={`domains.${index}.name`}
                      label={`Topic ${index + 1} name`}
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
                    label={`Topic ${index + 1} description`}
                    hideLabel
                    layout="stack"
                    placeholder="What it covers: programming, debugging, shell commands"
                    autoComplete="off"
                  />
                </div>
                <HandledBy topic={preview?.domains.find((d) => d.name === names[index])} />
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={`Remove topic ${index + 1}`}
                onClick={() => remove(index)}
              >
                <XIcon aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
      )}

      {unlisted.length > 0 ? (
        <div className="oai:flex oai:flex-col oai:gap-2">
          {unlisted.map((topic) => (
            <div key={topic.name} className="oai:flex oai:flex-wrap oai:items-center oai:gap-2 oai:text-sm">
              <span className="oai:text-muted-foreground">
                {topic.models.join(', ')} {topic.models.length === 1 ? 'is' : 'are'} good at{' '}
                {topic.name}, which is not in the list.
              </span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={full}
                onClick={() =>
                  append(
                    COMMON_TOPICS.find((t) => t.name === topic.name) ?? {
                      name: topic.name,
                      description: '',
                    },
                  )
                }
              >
                <PlusIcon aria-hidden /> Add {topic.name}
              </Button>
            </div>
          ))}
        </div>
      ) : null}

      <div className="oai:flex oai:flex-wrap oai:items-center oai:gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={full}
          onClick={() => append({ name: '', description: '' })}
        >
          <PlusIcon aria-hidden /> Add topic
        </Button>
        {fields.length > 0 && common.length > 0 && !full ? (
          <div
            role="group"
            aria-label="Common topics"
            className="oai:flex oai:flex-wrap oai:items-center oai:gap-1"
          >
            <span className="oai:ml-2 oai:text-sm oai:text-muted-foreground">Common:</span>
            {common.map((topic) => (
              <Button
                key={topic.name}
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => append({ ...topic })}
              >
                {topic.name}
              </Button>
            ))}
          </div>
        ) : null}
      </div>
      {listError ? <FieldError>{listError}</FieldError> : null}

      <div className="oai:max-w-md">
        <SelectField
          name="default_domain"
          label="Default topic"
          layout="stack"
          options={defaults}
          description="Used when the classifier is unsure about a new chat, and for models without a topic."
        />
      </div>
    </FormSection>
  );
}
