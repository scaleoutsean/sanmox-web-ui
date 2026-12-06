# SANmox web prototype

This is an experimental, localhost-only provisioning and removal workflow for SANtricity **NVMe/RoCE** SANs with Proxmox Virtualization Environment 9.3.1.

It is not production-ready or multi-user software. No authentication is provided by the app: other local processes/users may access it. Do not expose its port, reverse proxy it without authentication on the proxy or app, or use with production storage without additional hardening.

The stages are intentionally separate.

The application does not automatically roll back an array volume, mapping, NVMe connection, PV or VG. After any failed or timed-out operation, inspect the array, all nodes and PVE before retrying. Existing mappings to the selected host group are checked before a new mapping, but concurrent requests and unexpected response formats are not guaranteed safe.

For non-NVMe/RoCE protocols supported by PVE 9, simply create and present volumes to PVE host group and use PVE storage wizard. You *may* use SANmox TUI to automate LUN creation and presentation, if you prefer to do that from the shell.

## Setup

You will need `sanmox_lvm` plugin. You can get it [here](https://github.com/scaleoutsean/santricity-powershell/tree/master/sanmox/proxmox_plugin). See [this](https://scaleoutsean.github.io/2026/11/26/promox-93-netapp-solidfire-plugin.html#santricity-sanmox) for background.

The Web app requires Node.js 22, npm, OpenSSH and the SANtricity plugin installed on all PVE nodes. Provision the host group, its initiators, RoCE fabric, native NVMe multipath and SSH known-host entries first. The SSH identity must be available to the server through an agent or an unencrypted key. `PVE_URL` must address a selected node on which initialization will run.

```sh
cd web
# copy private SSH key to this folder and make its permissiosn 0600, something like: scp root@pve:/root/.ssh/id_rsa ssh-key && chmod 0600 ssh-key
npm install
npm run build
export SANTRICITY_URL='https://array.example:8443'
# it is recommended to use the proper WWN, but 1 will work as catch-all
export SANTRICITY_SYSTEM_ID='1'
# avoid using the admin role
export SANTRICITY_USERNAME='storage'
export SANTRICITY_PASSWORD='...'
export PVE_URL='https://pve-node.example:8006'
export PVE_TOKEN_ID='user@realm!token'
# remember to disable privilege separation or create a custom role for SAN management
export PVE_TOKEN_SECRET='...'
export PVE_SSH_USER='root'
# export PVE_SSH_KEY='/path/to/key/in/web/folder/ssh-key'
npm start
```

The SSH key must must not be readable by the world. The PVE token must have sufficient permissions to complete datastore-related tasks. Try both from the console, as well as `curl` to the SANtricity API, before using the app.

Open `http://127.0.0.1:3000`. Load pools without configuring PVE; creating a volume also checks PVE for naming conflicts and requires all PVE nodes to be online. Names contain 1–32 ASCII alphanumeric characters; the PVE storage and VG names are `<volume>-lvm` and `<volume>-vg`. Sizes are in GiB, including the SANtricity `gb` API unit. The default maximum is 65536 GiB (64 TiB); set `MAX_VOLUME_SIZE_GIB` to a positive whole number to change it. Configuration is read from the server environment. The browser receives only sanitized HTTPS endpoint origins (without embedded credentials, paths or queries), the system ID, TLS-verification flags and the size limit; authentication credentials remain on the server. Use properly trusted certificates. For a test simulator or lab with self-signed certificates, set `SANTRICITY_INSECURE=1` or `PVE_INSECURE=1` for the relevant connection only. These options disable certificate verification and must not be used in production.

To use a different local port, start the app with `PORT=3001 npm start`. For access from another machine, keep the app bound to localhost and create an SSH tunnel from that machine:

```sh
ssh -L 3001:127.0.0.1:3001 sean@sanmox-vm
```

Open `http://127.0.0.1:3001` locally. The tunnel's local port must match the app's `PORT`. A certificate error when loading pools concerns the app's HTTPS connection to SANtricity, not the HTTP connection through the tunnel. Renewing the certificate is preferred; for a lab with an expired certificate, `SANTRICITY_INSECURE=1 npm start` disables SANtricity certificate verification.

`SANTRICITY_URL` and `PVE_URL` are origins, not API paths. The array system ID should be explicitly set to the intended system WWN. If you use SANtricity simulator, do not attempt the connection or initialization stages against it because it can't work.

The app uses direct Node HTTPS requests for its small API surface rather than the rich-featured [Pyodide-based client](https://github.com/scaleoutsean/santricity-client). It handles successful empty bodies (including HTTP 204) without JSON parsing and keeps the optional TLS bypass scoped to each upstream request.

## Pages and workflows

- **Home** summarizes the configured endpoints and TLS settings. **Check connections** makes explicit read-only requests for array identity/status and cluster/node status. Each service reports success or failure independently; opening Home does not contact either upstream service.
- **Add volume** separates creation, host-group mapping, node connection and storage registration into four steps. Inputs and the selected step survive navigation between pages within the current browser session. Steps remain independent so provisioning can resume with an existing volume reference. Registration requires typing `INITIALIZE`.
- **Remove volume** selects a host group, streams candidate-inspection progress, shows blockers and presents an explicit removal review. Changing the group invalidates the previous inspection. Changing the selected volume resets its deletion choice and confirmation. Removal requires typing `REMOVE`; array deletion is optional and disabled when other mappings exist.

Inputs are not saved across a browser reload - the application is stateless. Controls are disabled during requests to prevent overlapping actions. Read-only inspection shows the real completed/total volume count, current volume/check and elapsed time; blocked volumes also count as checked. Removal itself repeats fresh safety checks before making changes.

When deploying updates, copy the updated `web/` source/backend files, run `npm run build` on the target (or deploy the rebuilt `dist/` alongside the backend), then restart the server. This UI update is not a single-file backend patch.

## Troubleshooting

The page does not contact SANtricity or PVE until an action is selected. **Load pools** calls SANtricity and also loads the selected array's trimmed chassis serial for step 4. **Load array serial** can reload it separately; the field remains editable. **Load host groups** calls SANtricity; **Load PVE nodes** calls PVE. Upstream errors identify the service, method and URL path in the page without including credentials or query parameters.

From the machine running the app, check whether SANtricity responds at the exact configured endpoint:

```sh
curl -k -sS -o /dev/null -w 'HTTP %{http_code}\n' --connect-timeout 5 --max-time 15 \
  "$SANTRICITY_URL/devmgr/v2/storage-systems/${SANTRICITY_SYSTEM_ID:-1}/storage-pools"
```

An HTTP 401 still demonstrates connectivity; this probe deliberately sends no credentials. The `-k` option is for lab certificates only. If the page itself does not load, check the app and SSH tunnel rather than the upstream APIs. If an operation times out after making a change, inspect its state before retrying.

## Hardware validation and cleanup

When creating a volume, the app prefills the namespace EUI from a valid, nonzero `extendedUniqueIdentifier` in the array response. If the identifier is missing or invalid, enter it manually. Changing the volume reference clears the EUI. Always verify the EUI against the namespace visible on each node before initialization; the prefilled value does not prove that the correct LUN is unused.

Enter one or two comma-separated discovery portal IPv4 addresses or FQDNs. Each PVE node resolves FQDNs to IPv4 using `getent`. The app attempts discovery on all online cluster nodes, reports offline nodes, and skips `nvme connect-all` when the namespace is already present. Otherwise it runs `nvme connect-all` for each portal, rescans matching RDMA controllers, and displays `nvme list-subsys` output. It continues after individual portal failures and reports them. A successful discovery command does not prove that every advertised path connected; inspect the subsystem paths, their state and ANA status before initialization. Discovery may advertise paths beyond the portal queried, depending on the array and fabric. ANA selects among available paths; it does not establish missing connections.

The `-p` option keeps a discovery controller alive; it does not by itself configure reconnection after reboot. Verify all paths and boot persistence separately. Hardware testing of multiple portals is still required.

The app does not verify that the PVE nodes are members of the selected SANtricity host group or that a LUN is unused on other systems. Verify these manually. Namespace initialization is destructive and can leave metadata behind on failure.

## Removal

Remove all PVE storage registrations, VM/CT dependencies, VGs and PVs yourself before inspecting candidates. The app checks PVE storage configuration, node disk and VG inventories, resolved PV paths, `lsblk`, and guest configurations and snapshots. Any unreachable node, unresolved device, remaining dependency, or guest disk referencing a missing storage blocks removal. The namespace must belong to exactly one identifiable NVMe subsystem with live RDMA controllers; other namespaces in that subsystem are allowed. The app never disconnects controllers during removal. The inspection is conservative but cannot prove that no external consumer or unsupported storage configuration uses the volume. Verify those independently and avoid concurrent configuration changes.

Namespace identity is resolved over SSH from `/dev/disk/by-id/nvme-eui.<array-EUI>` and checked against the `lsblk` device path. PVE's disk inventory need not contain an entry with that EUI; its matching device-path or EUI entries still block removal when marked in use. Missing by-id devices, invalid inventory responses, and inconsistent `lsblk` identity remain hard stops.

The UI uses `POST /api/removal/candidates/stream` with `{ "group": "<host-group-reference>" }`. It receives newline-delimited JSON progress records followed by a result or explicit error record; an interrupted stream is reported as a failed inspection rather than partial success. The existing `POST /api/removal/candidates` route remains compatible and returns JSON only after all mapped volumes have been checked. The server console also reports each volume and the start/completion of individual PVE, SANtricity, and SSH checks. If the request remains pending, the last `Checking` message identifies the outstanding check. Read-only checks are reused within that one scan to avoid repeatedly fetching the same node and guest inventories; actual removal always performs fresh checks.

The selected SANtricity host group is assumed to contain the PVE cluster's nodes. Mapped volumes without a plugin tag are included for compatibility with the earlier prototype and must be identified manually; volumes tagged for another plugin are excluded. Only the selected group is unmapped. Other mappings are reported, left untouched, and block array-volume deletion.

After verifying that the selected mapping is gone, the app runs `nvme ns-rescan` on the namespace's controllers on every PVE host. It leaves shared controllers and other namespaces connected, waits for udev, and checks that both the EUI by-id link and the original kernel block device disappear. The disappearance check polls for up to 10 seconds after udev settles. A rescan failure, remaining namespace, or inconclusive response stops cleanup: no volume deletion or metadata clearing follows. After successful verification on every host, choose either to delete the volume or leave it on the array and clear its metadata tags. Clearing tags does not erase volume data.

Operations are not transactional. If unmapping, a host rescan, or later array operation fails, the error lists completed actions; inspect every node and the array before manual recovery or retrying. The volume may already be unmapped even if host verification fails. An already absent array volume is reported without modifying nodes or mappings. The unmap/rescan/verify workflow has been validated in a development NVMe/RoCE lab; independently validate it against your array and PVE configuration.

## License 

- Apache 2.0

