import { useMemo } from 'react';
import { useWatch } from 'react-hook-form';

import { useDeployments, useModels } from '../../api';
import { previewRouting, type RoutingPreview, type SemanticForm } from '../../semantic-routing';

/**
 * What `auto` would do with the form as it is now, unsaved changes included, and the models as
 * deployed. Undefined until both lists have loaded, or models would briefly show as missing.
 */
export function useRoutingPreview(): RoutingPreview | undefined {
  const form = useWatch() as SemanticForm;
  const models = useModels().data;
  const deployments = useDeployments().data;
  return useMemo(
    () => (models && deployments ? previewRouting(form, models, deployments) : undefined),
    [form, models, deployments],
  );
}
