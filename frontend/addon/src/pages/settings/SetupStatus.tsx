import { useAddonPath } from '@oakestra/dashboard-sdk';
import { FormSection, plural, QueryErrorAlert, Skeleton, StatusDot } from '@oakestra/ui';
import { useWatch } from 'react-hook-form';
import { Link } from 'react-router';

import { useDeployments, useModels } from '../../api';
import type { ClassifierState, RoutingPreview, SemanticForm } from '../../semantic-routing';
import { useRoutingPreview } from './useRoutingPreview';

interface Step {
  title: string;
  done: boolean;
  text: string;
}

const CLASSIFIER_TEXT: Record<ClassifierState, (name: string) => string> = {
  none: () => 'Choose the model that reads the requests.',
  missing: (name) => `${name} no longer exists. Choose another model.`,
  unsupported: (name) => `${name} does not serve Decisions. Choose another model.`,
  'not-ready': (name) => `${name} has no ready deployment. Topics are ignored until it does.`,
  ready: (name) => `${name} is ready.`,
};

function topicsStep(form: SemanticForm, preview: RoutingPreview): Step {
  const listed = preview.domains.filter((d) => d.described);
  const uncovered = listed.filter((d) => d.models.length === 0).map((d) => d.name);
  const title = 'List the topics';
  if (form.domains.length === 0) {
    return { title, done: false, text: 'Add the topics your requests are about.' };
  }
  if (uncovered.length > 0) {
    return { title, done: false, text: `No ready model for ${uncovered.join(', ')}.` };
  }
  return { title, done: true, text: `${plural(listed.length, 'topic')}, each with a ready model.` };
}

function modelsStep(form: SemanticForm, preview: RoutingPreview): Step {
  const title = 'Give models their topics';
  const rest = preview.withoutTopics;
  if (preview.readyModels === 0) {
    return { title, done: false, text: 'No chat model with auto turned on is ready.' };
  }
  if (preview.readyWithTopics === 0) {
    return { title, done: false, text: 'None of the ready models has a topic yet. Edit a model and fill in Good at.' };
  }
  return {
    title,
    done: true,
    text:
      rest.length > 0
        ? `These have no topic and get ${form.default_domain}: ${rest.join(', ')}.`
        : 'Every model has a topic.',
  };
}

/** What "Best match" still needs, checked against the unsaved form and the deployed models. */
export function SetupStatus() {
  const form = useWatch() as SemanticForm;
  const preview = useRoutingPreview();
  const models = useModels();
  const deployments = useDeployments();
  const addonPath = useAddonPath();
  const error = models.error ?? deployments.error;

  const steps: Step[] = preview
    ? [
        {
          title: 'Choose a classifier',
          done: preview.classifier === 'ready',
          text: CLASSIFIER_TEXT[preview.classifier](form.classifier),
        },
        topicsStep(form, preview),
        modelsStep(form, preview),
      ]
    : [];

  return (
    <FormSection
      id="semantic-setup"
      title="Setup"
      layout="stack"
      description="auto works without these too, it just can't match requests to models as well."
    >
      {preview ? (
        <ol aria-label="Setup steps" className="oai:flex oai:flex-col oai:divide-y oai:rounded-lg oai:border">
          {steps.map((step, index) => (
            <li key={step.title} className="oai:flex oai:items-center oai:gap-3 oai:px-4 oai:py-3">
              <StatusDot tone={step.done ? 'success' : 'warning'} />
              <div className="oai:min-w-0 oai:flex-1">
                <p className="oai:text-sm oai:font-medium">
                  {index + 1}. {step.title}
                  <span className="oai:sr-only">{step.done ? ' (done)' : ' (to do)'}</span>
                </p>
                <p className="oai:text-sm oai:text-muted-foreground">{step.text}</p>
              </div>
              {index === 2 ? (
                <Link
                  to={addonPath('models')}
                  className="oai:shrink-0 oai:text-sm oai:underline oai:underline-offset-4"
                >
                  Open models
                </Link>
              ) : null}
            </li>
          ))}
        </ol>
      ) : error ? (
        <QueryErrorAlert
          title="Could not load the models"
          error={error}
          onRetry={() => {
            void models.refetch();
            void deployments.refetch();
          }}
        />
      ) : (
        <Skeleton className="oai:h-40 oai:w-full" />
      )}
    </FormSection>
  );
}
