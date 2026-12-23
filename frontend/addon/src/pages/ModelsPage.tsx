import {
  Badge,
  Button,
  ConfirmDialog,
  CopyButton,
  DropdownMenuItem,
  DropdownMenuSeparator,
  EmptyState,
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemTitle,
  Page,
  plural,
  QueryState,
  RowMenu,
  RowMenuItem,
} from '@oakestra/ui';
import { DataList, type DataListSortOption } from '@oakestra/ui/data-table';
import { BoxIcon, GpuIcon, MemoryStickIcon, PencilIcon, PlusIcon, Trash2Icon } from 'lucide-react';
import { useState } from 'react';

import { useDeleteModel, useDeployments, useIsAdmin, useModels } from '../api';
import { capabilitiesOf, formatMb } from '../lib';
import type { CatalogModel, Model } from '../types';
import { CatalogDialog } from './CatalogDialog';
import { ModelDialog } from './ModelDialog';

function Resources({ model }: { model: Model }) {
  return (
    <span className="oakai:inline-flex oakai:items-center oakai:gap-3 oakai:whitespace-nowrap oakai:text-sm oakai:tabular-nums">
      <span className="oakai:inline-flex oakai:items-center oakai:gap-1" title="Memory">
        <MemoryStickIcon aria-hidden className="oakai:size-4 oakai:text-muted-foreground" />
        {formatMb(model.memory_mb)}
      </span>
      <span
        className={
          model.vgpus > 0
            ? 'oakai:inline-flex oakai:items-center oakai:gap-1'
            : 'oakai:inline-flex oakai:items-center oakai:gap-1 oakai:text-muted-foreground'
        }
        title="GPUs"
      >
        <GpuIcon aria-hidden className="oakai:size-4 oakai:text-muted-foreground" />
        {model.vgpus > 0 ? `${model.vgpus} GPU` : 'No GPU'}
      </span>
    </span>
  );
}

const CAPABILITY_LABELS = {
  chat: 'Chat',
  decisions: 'Decisions',
  embeddings: 'Embeddings',
} as const;

const searchValue = (model: Model) =>
  [model.name, model.reference, ...capabilitiesOf(model)].join(' ');

const SORT_OPTIONS: readonly DataListSortOption<Model>[] = [
  { id: 'name', label: 'Name', value: (model) => model.name },
  { id: 'memory', label: 'Most memory', value: (model) => model.memory_mb, desc: true },
];

export function ModelsPage() {
  const models = useModels();
  const deployments = useDeployments();
  const admin = useIsAdmin();
  const [picking, setPicking] = useState(false);
  // A model is edited, a catalog entry prefills the create dialog, and {} leaves it empty.
  const [editing, setEditing] = useState<{ model?: Model; catalog?: CatalogModel } | null>(null);
  const [deleting, setDeleting] = useState<Model | null>(null);
  const remove = useDeleteModel();

  const deploymentCount = (model: Model) =>
    deployments.data?.filter((d) => d.model_id === model.id).length;

  const deleteBlocker = (model: Model): string | undefined => {
    const own = deployments.data?.filter((d) => d.model_id === model.id);
    if (!own?.length) return undefined;
    return own.every((d) => d.state === 'deleting')
      ? 'Its deployments are still being removed.'
      : 'Remove its deployments first.';
  };

  // A deployment can still appear while the dialog is open.
  const deleteDescription = (() => {
    const own = deleting ? (deployments.data?.filter((d) => d.model_id === deleting.id) ?? []) : [];
    if (own.length === 0) return 'The model definition is removed. Clients can no longer request it.';
    if (own.every((d) => d.state === 'deleting'))
      return 'This model is still being removed from its nodes, so the backend will refuse for now. Wait until that finishes, then delete it.';
    return 'This model still has deployments, so the backend will refuse. Remove them on the Deployments page first.';
  })();

  const addButton = (
    <Button onClick={() => setPicking(true)}>
      <PlusIcon aria-hidden /> Add model
    </Button>
  );

  return (
    <Page
      title="Models"
      description="LLMs that can be placed on worker nodes and served through the endpoint."
      actions={admin && models.data?.length ? addButton : null}
    >
      <QueryState query={models} errorTitle="Could not load the models" skeleton="list">
        {(data) => (
          <DataList
            label="Models"
            noun="model"
            data={data}
            getRowId={(model) => model.id}
            searchValue={searchValue}
            searchPlaceholder="Search models"
            sortOptions={SORT_OPTIONS}
            emptyState={
              <EmptyState
                icon={<BoxIcon />}
                title="No models yet"
                description={
                  admin
                    ? 'A model is a ModelPack reference plus the engine that serves it. Add one, then place it on a node on the Deployments page.'
                    : 'An admin has not added any models yet.'
                }
                actions={admin ? addButton : undefined}
              />
            }
            renderItem={(model) => {
              const count = deploymentCount(model);
              const blocker = deleteBlocker(model);
              return (
                <Item data-testid={`model-${model.name}`} className="oakai:flex-wrap">
                  <ItemContent className="oakai:min-w-48">
                    <ItemTitle>
                      {model.name}
                      {model.auto ? (
                        <Badge
                          variant="secondary"
                          title='The scheduler may pick this model for "model": "auto"'
                        >
                          auto
                        </Badge>
                      ) : null}
                      {capabilitiesOf(model).map((capability) => (
                        <Badge key={capability} variant="outline">
                          {CAPABILITY_LABELS[capability]}
                        </Badge>
                      ))}
                    </ItemTitle>
                    <ItemDescription className="oakai:flex oakai:min-w-0 oakai:items-center oakai:gap-1">
                      <code className="oakai:min-w-0 oakai:truncate oakai:font-mono" title={model.reference}>
                        {model.reference}
                      </code>
                      <CopyButton
                        value={model.reference}
                        label={`Copy the reference of ${model.name}`}
                        size="icon-xs"
                        className="oakai:relative oakai:z-10 oakai:shrink-0"
                      />
                    </ItemDescription>
                  </ItemContent>
                  <ItemActions className="oakai:gap-4">
                    <Resources model={model} />
                    <span
                      className={
                        count
                          ? 'oakai:w-28 oakai:text-right oakai:text-sm oakai:tabular-nums'
                          : 'oakai:w-28 oakai:text-right oakai:text-sm oakai:tabular-nums oakai:text-muted-foreground'
                      }
                    >
                      {count === undefined ? '-' : plural(count, 'deployment')}
                    </span>
                    {admin ? (
                      <RowMenu label={`Actions for ${model.name}`}>
                        <DropdownMenuItem onSelect={() => setEditing({ model })}>
                          <PencilIcon aria-hidden />
                          Edit
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <RowMenuItem
                          variant="destructive"
                          disabled={blocker !== undefined}
                          disabledReason={blocker}
                          onSelect={() => setDeleting(model)}
                        >
                          <Trash2Icon aria-hidden />
                          Delete
                        </RowMenuItem>
                      </RowMenu>
                    ) : null}
                  </ItemActions>
                </Item>
              );
            }}
          />
        )}
      </QueryState>

      {picking ? (
        <CatalogDialog
          models={models.data ?? []}
          onPick={(entry) => {
            setPicking(false);
            setEditing(entry ? { catalog: entry } : {});
          }}
          onClose={() => setPicking(false)}
        />
      ) : null}
      {editing !== null ? (
        <ModelDialog
          key={editing.model?.id ?? editing.catalog?.reference ?? 'new'}
          model={editing.model}
          catalog={editing.catalog}
          deployed={!!editing.model && !!deploymentCount(editing.model)}
          onClose={() => setEditing(null)}
        />
      ) : null}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={`Delete ${deleting?.name ?? 'model'}?`}
        description={deleteDescription}
        confirmLabel="Delete model"
        pendingLabel="Deleting..."
        destructive
        pending={remove.isPending}
        onConfirm={() => deleting && remove.mutate(deleting, { onSettled: () => setDeleting(null) })}
      />
    </Page>
  );
}
