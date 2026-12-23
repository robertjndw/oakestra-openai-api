# Running on a real Oakestra

1. Create a dedicated Oakestra user for the addon. The deploy loop runs
   without a logged-in user and dashboard tokens expire after 10 minutes, so the addon logs in with
   its own credentials (`OAKAI_OAKESTRA_USER`, `OAKAI_OAKESTRA_PASSWORD`, `OAKAI_OAKESTRA_ORG`).
2. Edit the placeholders in `oakestra-addon.json` (`CHANGE_ME`), then
   submit it to the marketplace and install it:

   ```sh
   MARKETPLACE_URL=http://<root>:11102 ADDONS_MANAGER_URL=http://<root>:11101 \
     deploy/register-addon.py oakestra-addon.json
   ```

   A marketplace that does not know a field rejects the manifest with "Unknown field". Delete these
   from the manifest before registering it there: `scope` without p2p support, `ui` without the
   addons-v2 work. Without `ui` the dashboard has no OakAI page, so models are managed through the
   admin API, which only the Docker network reaches (`http://root_oakai:8081/admin/v1`).

   The script uses only the Python standard library, is safe to run again and waits for the addon
   to become active. It does not update an addon that is already registered: if the services in the
   manifest have changed, it stops and names the differences. Delete the installed addon and its
   marketplace definition, then run it again; the data volume `ooa_data` is kept.

   The addon publishes the `oakai` service (public `/v1` on host port 8095, data volume
   `ooa_data`) and the `oakai_ui` service. Images are published to
   `ghcr.io/robertjndw/oakestra-oakai` (server), `...-addon-ui` and `...-fakeoak`.
3. Prepare each worker node that should run models:
   - Run the upstream CNCF modelpack CSI driver (`model.csi.modelpack.org`) on the worker, with
     `rshared` mount propagation for `/var/lib/oakestra/csi` so the mounts reach the engine
     container.
   - Register it with the node engine using exactly the name the driver reports, because the node
     engine mounts volumes by that name:
     `NodeEngine config csi add model.csi.modelpack.org unix://<driver socket>`.
   - Give the driver credentials for the registry that holds your models. Registry mirrors are
     driver configuration too (`pull_config.mirrors`, or `pull_config.registry_config_path` for a
     containerd-style hosts directory); the addon sends nothing for them.
   - Optional, for download progress in the UI: enable the driver's second gRPC listener with
     `external_csi_endpoint: tcp://0.0.0.0:<port>` in its `config.yaml`, and set
     `OAKAI_MODEL_CSI_STATUS_PORT` to that port. The addon must reach that port on each node's IP.
     `external_csi_authorization: <token>` makes the driver require a token; give the same value to
     `OAKAI_MODEL_CSI_STATUS_TOKEN`. The listener is plaintext, so the token travels in the clear like
     the engine keys do: firewall the port from everyone but the addon. A node without the listener
     shows no progress.
   - GPU nodes need the NVIDIA container toolkit.
   - Engines are published on host ports `18000-18999` (`OAKAI_ENGINE_PORT_RANGE`). Make them reachable
     from the root host and firewalled from everyone else.
4. On the Deployments page, only nodes that advertise the modelpack driver can be chosen.

For a p2p (clusterless) network, see [p2p.md](p2p.md).

## Upgrading from openai-api

The addon used to be called `openai-api`, with images `oakestra-openai-api*` and `OOA_` variables.
Upgrading keeps your data, and existing clients keep working:

- `OOA_` variables still work; the server logs which ones to rename to `OAKAI_`.
- An existing `ooa.db` in the data directory is used as is; only new installs create `oakai.db`.
  The data volume in `oakestra-addon.json` is still called `ooa_data` for the same reason.
- The Oakestra application keeps its default name `openaiapi` in namespace `ooa`, so running
  engines are adopted instead of started again.
- API keys starting with `sk-ooa-` and scheduler hint headers `X-OOA-*` are still accepted.

These do change: the addon name (the dashboard shows it as OakAI under `/addon-assets/oakai/`), the
image names (`ghcr.io/robertjndw/oakestra-oakai*`), the backend container (`root_oakai`) and the
debug response headers (`X-OAKAI-Deployment`, `X-OAKAI-Node`, `X-OAKAI-Model`).

Because of the new name, Oakestra treats OakAI as a second addon. The two must not run at the same
time: they share host port 8095 and the database.

1. Disable or delete the `openai-api` addon in the dashboard and wait until the container `root_ooa`
   is gone. Running engines are not touched.
2. Keep the Docker volume `ooa_data`.
3. Copy your settings into the `environment` block of the new `oakestra-addon.json`. The old
   `OOA_` names still work, but remove the `OAKAI_` entry of the same setting, which would win.
4. Register and install it as in step 2 at the top. OakAI then adopts the running engines.

## Known limitations

- The modelpack CSI path has not been tried on a real Oakestra node yet. It rests on reading the
  Oakestra sources: the SLA volume `config` map reaches the driver as VolumeContext. Everything else
  has run only against the fake Oakestra.
- The node engine gives a CSI publish one hour (older node engines: 2 minutes) and does not retry.
  With async mount (the default) a deployment whose model takes longer still fails at that limit,
  but the driver keeps downloading, and one Retry during or after the download picks it up. Without
  async mount the driver discards what it has when it is cut off, so such a model can not be
  deployed.
- Removing a deployment that failed this way does not cancel the background download: the node
  engine never unpublishes a volume whose publish failed, so the driver finishes it regardless.
- `OAKAI_SCHEDULE_TIMEOUT` (15 minutes) has to cover the model download as well. Raise it for large
  models or slow links. Without async mount a deployment that failed on it starts the download
  again on Retry. A deployment that failed on this timeout keeps its service and recovers on its
  own if the engine starts later, without a Retry or a second download.
- The model volume is mounted read-write.
- The SLA has no field for shared memory size, so engines that need a large `/dev/shm` cannot set it.
- The dashboard UI part needs the addons-v2 work in Oakestra and the dashboard (addon `ui` block
  support), which is not merged yet. The backend, the admin API and the `/v1` endpoint do not depend
  on it and work without it, once `ui` is deleted from the manifest. The same goes for `scope` on a
  marketplace without p2p support.
- Remove and Retry reuse the host port (and Retry the volume id) right away. Oakestra tears
  instances down asynchronously, so on a real node the new container can race the old one for the
  port or the volume and fail; press Retry again once the old instance is gone.
- Each engine's key is visible in the service's SLA `cmd` to anyone who can read the service in
  Oakestra.
