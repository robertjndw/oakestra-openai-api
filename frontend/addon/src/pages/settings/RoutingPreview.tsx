import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  FormSection,
  QueryErrorAlert,
  Skeleton,
} from '@oakestra/ui';
import { AlertTriangleIcon, CheckIcon } from 'lucide-react';
import { useWatch } from 'react-hook-form';

import { useDeployments, useModels } from '../../api';
import { previewRouting, type SemanticForm } from '../../semantic-routing';

/**
 * What `auto` would do with the form as it is now and the models as deployed. Nothing is
 * saved or sent; it recomputes as the form or the deployments change.
 */
export function RoutingPreview() {
  const values = useWatch() as SemanticForm;
  const models = useModels();
  const deployments = useDeployments();

  return (
    <FormSection
      id="semantic-preview"
      title="Routing preview"
      layout="stack"
      description="The ready models for each domain, based on the form above, including unsaved changes."
    >
      {models.error || deployments.error ? (
        <QueryErrorAlert
          title="Could not load the models"
          error={models.error ?? deployments.error}
          onRetry={() => {
            void models.refetch();
            void deployments.refetch();
          }}
        />
      ) : !models.data || !deployments.data ? (
        <Skeleton className="oai:h-24 oai:w-full" />
      ) : (
        <PreviewBody form={values} models={models.data} deployments={deployments.data} />
      )}
    </FormSection>
  );
}

function PreviewBody({
  form,
  models,
  deployments,
}: {
  form: SemanticForm;
  models: Parameters<typeof previewRouting>[1];
  deployments: Parameters<typeof previewRouting>[2];
}) {
  const preview = previewRouting(form, models, deployments);
  return (
    <div className="oai:flex oai:flex-col oai:gap-4">
      <ul aria-label="Domains" className="oai:flex oai:flex-col oai:divide-y oai:rounded-lg oai:border">
        {preview.domains.map((domain) => (
          <li
            key={domain.name}
            data-testid={`preview-domain-${domain.name}`}
            className="oai:flex oai:flex-wrap oai:items-center oai:gap-2 oai:px-3 oai:py-2"
          >
            <span className="oai:w-40 oai:font-mono oai:text-sm">{domain.name}</span>
            {domain.isDefault ? <Badge variant="outline">default</Badge> : null}
            {!domain.described ? <Badge variant="outline">not described</Badge> : null}
            <span className="oai:flex oai:flex-1 oai:flex-wrap oai:gap-1.5">
              {domain.models.length === 0 ? (
                <span className="oai:text-sm oai:text-muted-foreground">No ready model</span>
              ) : (
                domain.models.map((m) => (
                  <Badge key={m.name} variant="secondary">
                    {m.name}
                    {m.deployments > 1 ? ` x${m.deployments}` : ''}
                  </Badge>
                ))
              )}
            </span>
          </li>
        ))}
      </ul>
      {preview.warnings.length > 0 ? (
        <Alert variant="warning">
          <AlertTriangleIcon aria-hidden />
          <AlertTitle>
            {preview.warnings.length === 1 ? '1 warning' : `${preview.warnings.length} warnings`}
          </AlertTitle>
          <AlertDescription>
            <ul className="oai:flex oai:list-disc oai:flex-col oai:gap-0.5 oai:pl-4">
              {preview.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      ) : (
        <p className="oai:flex oai:items-center oai:gap-2 oai:text-sm oai:text-muted-foreground">
          <CheckIcon aria-hidden className="oai:size-4" /> No warnings.
        </p>
      )}
    </div>
  );
}
