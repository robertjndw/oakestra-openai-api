import { Page, QueryState } from '@oakestra/ui';

import { useAccess, useDirectory, useMe, useSettings } from '../api';
import { GeneralSettings } from './access/GeneralSettings';
import { adminNames, buildRows } from './access/model';
import { UsersSection } from './access/UsersSection';

export function SettingsPage() {
  const settings = useSettings();
  const access = useAccess();
  const directory = useDirectory();
  const me = useMe().data;

  return (
    <Page
      title="Settings"
      description="Control who may use the endpoint, how much, and how requests for the model auto are spread across your deployments."
      width="readable"
    >
      <QueryState
        queries={[settings, access] as const}
        errorTitle="Could not load the settings"
        skeleton="form"
      >
        {(settingsData, accessData) => {
          // A failed directory call behaves like an unavailable one: the UI falls back to typed
          // names.
          const dir = directory.data;
          const admins = adminNames(dir, me);
          const rows = buildRows(accessData, dir, admins);
          return (
            <>
              <GeneralSettings
                settings={settingsData}
                access={accessData}
                rows={rows}
                directoryAvailable={dir?.available === true}
              />
              <UsersSection
                data={accessData}
                rows={rows}
                directory={dir}
                admins={admins}
                directoryPending={directory.isPending}
              />
            </>
          );
        }}
      </QueryState>
    </Page>
  );
}
