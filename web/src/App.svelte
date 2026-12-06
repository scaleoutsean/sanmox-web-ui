<script>
  import { onMount } from 'svelte';
  import { call, inspectMappedVolumes } from './api.js';

  let page = 'home';
  let config = null;
  let status = null;
  let busyAction = '';
  let messages = { home: '', add: '', remove: '' };
  let errors = { home: '', add: '', remove: '' };
  let details = { home: '', add: '', remove: '' };
  let addStep = 0;
  const addSteps = ['Create volume', 'Map host group', 'Connect nodes', 'Register storage'];
  let pools = [];
  let groups = [];
  let availableNodes = [];
  let nodes = [];
  let pool = '';
  let addGroup = '';
  let name = '';
  let size = 5;
  let volumeRef = '';
  let namespace = '';
  let portal = '';
  let serial = '';
  let confirmation = '';
  let removeGroup = '';
  let candidates = [];
  let blocked = [];
  let inspectionDone = false;
  let progress = null;
  let elapsedSeconds = 0;
  let removalRef = '';
  let deleteVolume = false;
  let removalConfirmation = '';

  $: busy = Boolean(busyAction);
  $: selectedCandidate = candidates.find((item) => item.volumeRef === removalRef);
  $: canDelete = selectedCandidate && !selectedCandidate.otherMappings.length;

  async function run(label, action) {
    if (busyAction) return;
    const actionPage = page;
    busyAction = label;
    errors = { ...errors, [actionPage]: '' };
    messages = { ...messages, [actionPage]: '' };
    details = { ...details, [actionPage]: '' };
    try {
      await action();
    } catch (error) {
      errors = { ...errors, [actionPage]: error.message };
    } finally {
      busyAction = '';
    }
  }

  function show(value, summary) {
    messages = { ...messages, [page]: summary || (typeof value === 'string' ? value : 'Operation completed.') };
    details = { ...details, [page]: typeof value === 'string' ? '' : JSON.stringify(value, null, 2) };
  }

  async function loadSerial() {
    serial = '';
    serial = (await call('/api/array')).serial;
  }

  function clearInspection() {
    candidates = [];
    blocked = [];
    inspectionDone = false;
    progress = null;
    removalRef = '';
    removalConfirmation = '';
    deleteVolume = false;
    messages = { ...messages, remove: '' };
    errors = { ...errors, remove: '' };
    details = { ...details, remove: '' };
  }

  async function inspect() {
    clearInspection();
    elapsedSeconds = 0;
    progress = { total: null, completed: 0, volume: null, detail: 'Starting inspection' };
    const started = Date.now();
    const timer = setInterval(() => { elapsedSeconds = Math.floor((Date.now() - started) / 1000); }, 1000);
    try {
      const result = await inspectMappedVolumes(removeGroup, (update) => { progress = update; });
      candidates = result.candidates;
      blocked = result.blocked;
      inspectionDone = true;
      show(`Inspection complete: ${candidates.length} candidates and ${blocked.length} blocked volumes.`);
    } catch (error) {
      progress = { ...progress, detail: 'Inspection did not complete. Review the error above before trying again.' };
      throw error;
    } finally {
      clearInterval(timer);
    }
  }

  onMount(() => {
    run('Loading configuration', async () => { config = await call('/api/config'); });
  });
</script>

<svelte:head><title>SANmox · {page === 'home' ? 'Home' : page === 'add' ? 'Add volume' : 'Remove volume'}</title></svelte:head>

<div class="app-shell">
  <header>
    <div class="header-inner">
      <button class="brand" disabled={busy} onclick={() => { page = 'home'; }}>SANmox <span>Storage workflows</span></button>
      <nav aria-label="Main navigation">
        {#each [['home', 'Home'], ['add', 'Add volume'], ['remove', 'Remove volume']] as [target, label]}
          <button class:active={page === target} aria-current={page === target ? 'page' : undefined} disabled={busy} onclick={() => { page = target; }}>{label}</button>
        {/each}
      </nav>
    </div>
  </header>

  <main aria-busy={busy}>
    <aside class="lab-notice">Lab tool · Every action is real. No automatic rollback. Verify the array, host group, nodes and namespace before making changes.</aside>

    <div class="page-heading">
      <div>
        <p class="eyebrow">SANtricity + Proxmox VE</p>
        <h1>{page === 'home' ? 'Storage overview' : page === 'add' ? 'Add a volume' : 'Remove a volume'}</h1>
        <p class="muted">{page === 'home' ? 'Check your endpoints, then choose a workflow.' : page === 'add' ? 'Provision array storage and register it with your PVE cluster.' : 'Inspect dependencies before unmapping and removing storage.'}</p>
      </div>
      {#if page === 'home'}
        <button class="secondary" disabled={busy || !config} onclick={() => run('Checking connections', async () => {
          status = null;
          status = await call('/api/status');
          show('Connection checks finished. Review each service below.');
        })}>Check connections</button>
      {/if}
    </div>

    {#if errors[page]}<div class="notice error" role="alert">{errors[page]}</div>{/if}
    {#if messages[page]}
      <div class="notice success" role="status">
        {messages[page]}
        {#if details[page]}<details><summary>Operation details</summary><pre>{details[page]}</pre></details>{/if}
      </div>
    {/if}
    {#if busy && busyAction !== 'Inspecting mapped volumes'}<p class="activity" role="status">{busyAction}…</p>{/if}

    {#if page === 'home'}
      <div class="grid two">
        <section class="card endpoint">
          <div class="card-heading"><h2>SANtricity</h2><span class="badge" class:healthy={status?.santricity.ok} class:unhealthy={status && !status.santricity.ok}>{status ? status.santricity.ok ? 'Connected' : 'Check failed' : busyAction === 'Checking connections' ? 'Checking…' : 'Not checked'}</span></div>
          <p class="endpoint-url">{config?.santricity.endpoint || 'SANTRICITY_URL is not configured'}</p>
          <dl>
            <div><dt>System ID</dt><dd>{config?.santricity.systemId || '—'}</dd></div>
            <div><dt>Array name</dt><dd>{status?.santricity.ok ? status.santricity.name : '—'}</dd></div>
            <div><dt>Serial</dt><dd>{status?.santricity.ok ? status.santricity.serial : '—'}</dd></div>
            <div><dt>TLS verification</dt><dd>{config ? config.santricity.tlsVerified ? 'Enabled' : 'Disabled (lab only)' : '—'}</dd></div>
          </dl>
          {#if status?.santricity.ok && status.santricity.status}<p class="muted">Array status: {status.santricity.status}</p>{/if}
          {#if status && !status.santricity.ok}<p class="service-error" role="alert">{status.santricity.error}</p>{/if}
        </section>
        <section class="card endpoint">
          <div class="card-heading"><h2>Proxmox VE</h2><span class="badge" class:healthy={status?.pve.ok} class:unhealthy={status && !status.pve.ok}>{status ? status.pve.ok ? 'Connected' : 'Check failed' : busyAction === 'Checking connections' ? 'Checking…' : 'Not checked'}</span></div>
          <p class="endpoint-url">{config?.pve.endpoint || 'PVE_URL is not configured'}</p>
          <dl>
            <div><dt>Cluster</dt><dd>{status?.pve.ok ? status.pve.name : '—'}</dd></div>
            <div><dt>Nodes online</dt><dd>{status?.pve.ok ? `${status.pve.online} of ${status.pve.nodes}` : '—'}</dd></div>
            <div><dt>Storage plugin</dt><dd>santricity_lvm</dd></div>
            <div><dt>TLS verification</dt><dd>{config ? config.pve.tlsVerified ? 'Enabled' : 'Disabled (lab only)' : '—'}</dd></div>
          </dl>
          {#if status?.pve.ok && status.pve.online !== status.pve.nodes}<p class="warning">Some nodes are offline. Removal requires all nodes to be reachable.</p>{/if}
          {#if status && !status.pve.ok}<p class="service-error" role="alert">{status.pve.error}</p>{/if}
        </section>
      </div>
      <h2 class="section-title">Choose a workflow</h2>
      <div class="grid two">
        <section class="card workflow-card">
          <span class="workflow-number">01 / Provision</span>
          <h2>Add volume</h2>
          <p>Create a volume, map it to a host group, connect PVE nodes and register shared LVM storage.</p>
          <p class="muted">Names are derived consistently. Maximum size: {config ? `${config.maxVolumeSizeGiB} GiB` : 'loading…'}.</p>
          <button disabled={busy || !config} onclick={() => { page = 'add'; }}>Start add workflow</button>
        </section>
        <section class="card workflow-card">
          <span class="workflow-number">02 / Decommission</span>
          <h2>Remove volume</h2>
          <p>Find unencumbered volumes, review blockers, then unmap and verify removal on every PVE node.</p>
          <p class="muted">Keep the array volume and clear its tags, or explicitly choose to delete it.</p>
          <button class="secondary" disabled={busy || !config} onclick={() => { page = 'remove'; }}>Start remove workflow</button>
        </section>
      </div>
      <p class="footnote">Endpoints are read from the server environment. Credentials are never displayed. Connection checks are read-only and run only when requested.</p>
    {:else if page === 'add'}
      <nav class="stepper" aria-label="Add volume steps">
        {#each addSteps as title, index}
          <button class:current={addStep === index} aria-current={addStep === index ? 'step' : undefined} disabled={busy} onclick={() => { addStep = index; }}><span>{index + 1}</span>{title}</button>
        {/each}
      </nav>
      <section class="card">
        <p class="eyebrow">Step {addStep + 1} of 4</p>
        <h2>{addSteps[addStep]}</h2>
        <fieldset disabled={busy}>
          {#if addStep === 0}
            <p class="muted">Creation checks for conflicting storage and VG names on every PVE node. The simulator supports array operations only, not NVMe connections.</p>
            <button class="secondary" onclick={() => run('Loading pools and array serial', async () => {
              pools = await call('/api/pools');
              await loadSerial();
              show(`Found ${pools.length} pools; array serial loaded.`);
            })}>Load pools</button>
            <label>Pool or RAID group
              <select bind:value={pool}><option value="">Select a pool</option>{#each pools as item}<option value={item.id}>{item.label} ({item.raidLevel})</option>{/each}</select>
            </label>
            <div class="grid two">
              <label>Volume name <input bind:value={name} maxlength="32" pattern="[A-Za-z0-9]+" placeholder="e.g. kvcache" /><small>1–32 alphanumeric characters.</small></label>
              <label>Size (GiB) <input type="number" min="1" max={config?.maxVolumeSizeGiB} step="1" bind:value={size} /><small>Maximum {config?.maxVolumeSizeGiB} GiB.</small></label>
            </div>
            <div class="derived"><span>PVE storage <strong>{name ? `${name}-lvm` : '—'}</strong></span><span>Volume group <strong>{name ? `${name}-vg` : '—'}</strong></span></div>
            <div class="actions"><button disabled={!config || !pool || !/^[A-Za-z0-9]{1,32}$/.test(name) || !Number.isSafeInteger(size) || size < 1 || size > config.maxVolumeSizeGiB} onclick={() => run('Creating volume', async () => {
              const result = await call('/api/volume', { pool, name, size });
              volumeRef = result.volumeRef;
              namespace = result.eui || '';
              show(result, `Volume created. ${result.eui ? 'Verify the prefilled EUI on each node.' : 'No valid EUI returned; enter and verify it manually before initialization.'}`);
              addStep = 1;
            })}>Create volume</button></div>
          {:else if addStep === 1}
            <p class="muted">Use a host group whose members correspond to the intended PVE nodes. You can enter an existing volume reference to resume provisioning.</p>
            <button class="secondary" onclick={() => run('Loading host groups', async () => { groups = await call('/api/groups'); show(`Found ${groups.length} host groups.`); })}>Load host groups</button>
            <label>Host group <select bind:value={addGroup}><option value="">Select a host group</option>{#each groups as item}<option value={item.id}>{item.label}</option>{/each}</select></label>
            <label>Volume reference <input bind:value={volumeRef} oninput={() => { namespace = ''; }} /></label>
            <p class="warning">If mapping fails or times out, inspect existing mappings before retrying.</p>
            <div class="actions"><button disabled={!addGroup || !volumeRef} onclick={() => run('Mapping volume', async () => {
              show(await call('/api/map', { group: addGroup, volumeRef }) || 'Mapping request completed.');
              addStep = 2;
            })}>Map volume</button></div>
          {:else if addStep === 2}
            <p class="muted">Discovery runs on all online cluster nodes. Select nodes below for storage registration. RoCE networking, multipath and SSH host keys must already be configured.</p>
            <button class="secondary" onclick={() => run('Loading PVE nodes', async () => {
              availableNodes = await call('/api/nodes');
              nodes = nodes.filter((name) => availableNodes.some((node) => node.name === name && node.status === 'online'));
              show(`Found ${availableNodes.length} PVE nodes.`);
            })}>Load PVE nodes</button>
            <div class="node-list">{#each availableNodes as node}<label class="check"><input type="checkbox" value={node.name} bind:group={nodes} disabled={node.status !== 'online'} /><strong>{node.name}</strong><span class="muted">{node.status}</span></label>{/each}</div>
            <label>Discovery portals <input bind:value={portal} placeholder="192.0.2.1, storage.example.com" /><small>One or two IPv4 addresses or FQDNs, separated by a comma.</small></label>
            <label>Namespace EUI <input bind:value={namespace} placeholder="eui.0123456789abcdef0123456789abcdef" /></label>
            <p class="warning">Successful discovery does not prove redundancy. Inspect subsystem paths and ANA state, and verify reboot persistence separately.</p>
            <div class="actions"><button disabled={!portal || !namespace} onclick={() => run('Connecting and verifying nodes', async () => {
              const results = await call('/api/connect', { nodes, portal, eui: namespace });
              const failures = results.some((result) => !result.verification.ok || result.portals.some((item) => !item.ok));
              const succeeded = results.some((result) => result.verification.ok && result.portals.every((item) => item.ok));
              show(results, succeeded ? failures ? 'Partial success. Review failed nodes and paths before registering storage.' : 'Connection checks finished. Review subsystem paths before registering storage.' : 'Connection checks finished with no successful nodes.');
              if (!succeeded) errors = { ...errors, add: 'No node connected without errors. Inspect the results before retrying.' };
            })}>Rescan, connect and verify</button><button class="secondary" disabled={!nodes.length} onclick={() => { addStep = 3; }}>Continue to registration</button></div>
          {:else}
            <p class="warning">This writes LVM metadata. Verify that the EUI is the correct unused namespace on every selected host. PVE_URL must point to a selected node. A failed request can leave a PV or VG behind.</p>
            <button class="secondary" onclick={() => run('Loading array serial', async () => { await loadSerial(); show('Array serial loaded.'); })}>Load array serial</button>
            <label>Array serial <input bind:value={serial} /></label>
            <dl class="review">
              <div><dt>Volume reference</dt><dd>{volumeRef || 'Not selected'}</dd></div>
              <div><dt>Namespace</dt><dd>{namespace || 'Not selected'}</dd></div>
              <div><dt>PVE nodes</dt><dd>{nodes.join(', ') || 'None selected'}</dd></div>
            </dl>
            <p class="muted">Storage and VG names are derived on the server from the selected SANtricity volume.</p>
            <label>Type INITIALIZE to confirm <input bind:value={confirmation} autocomplete="off" /></label>
            <div class="actions"><button disabled={confirmation !== 'INITIALIZE' || !nodes.length || !volumeRef || !namespace || !serial} onclick={() => run('Initializing and registering storage', async () => {
              show(await call('/api/storage', { nodes, volumeRef, eui: namespace, serial, confirm: confirmation }), 'Initialization and storage registration request completed.');
              confirmation = '';
            })}>Initialize and register</button></div>
          {/if}
        </fieldset>
        <div class="step-footer">
          <button class="text-button" disabled={busy || addStep === 0} onclick={() => { addStep--; }}>Previous step</button>
          <span class="muted">Steps are independent. Returning to a previous step does not undo changes.</span>
        </div>
      </section>
    {:else}
      <section class="card">
        <div class="card-heading"><h2>1. Select a host group</h2><span class="badge">Read-only inspection</span></div>
        <p class="muted">Remove VM/CT, storage and LVM/VG dependencies using PVE tools first. All cluster nodes must be reachable.</p>
        <fieldset disabled={busy}>
          <button class="secondary" onclick={() => run('Loading host groups', async () => { groups = await call('/api/groups'); show(`Found ${groups.length} host groups.`); })}>Load host groups</button>
          <label>Host group <select bind:value={removeGroup} onchange={clearInspection}><option value="">Select a host group</option>{#each groups as item}<option value={item.id}>{item.label}</option>{/each}</select></label>
          <button disabled={!removeGroup} onclick={() => run('Inspecting mapped volumes', inspect)}>Inspect mapped volumes</button>
        </fieldset>
        {#if progress}
          <div class="inspection-progress" role="status" aria-live="polite">
            <div class="card-heading"><strong>{progress.total === null ? 'Loading inventory' : `Checked ${progress.completed} of ${progress.total} volumes`}</strong><span class="muted">{elapsedSeconds}s elapsed</span></div>
            {#if progress.total > 0}<progress value={progress.completed} max={progress.total} aria-label="Volumes inspected"></progress>{:else if busy}<progress aria-label="Loading inspection inventory"></progress>{/if}
            {#if progress.volume}<p>Volume: <strong>{progress.volume}</strong></p>{/if}
            <p class="muted">{progress.detail}</p>
          </div>
        {/if}
      </section>
      {#if inspectionDone}
        <section class="card">
          <div class="card-heading"><h2>2. Review volumes</h2><span class="badge">{candidates.length} candidates · {blocked.length} blocked</span></div>
          {#if blocked.length}
            <details class="blockers" open><summary>Blocked or inconclusive volumes</summary><ul>{#each blocked as item}<li><strong>{item.label}</strong><p>{item.reason}</p></li>{/each}</ul></details>
          {/if}
          {#if !candidates.length}<p class="muted">No removable candidates. Resolve the reported blockers before inspecting again.</p>{/if}
          <fieldset disabled={busy}>
            <label>Volume <select bind:value={removalRef} onchange={() => { removalConfirmation = ''; deleteVolume = false; }}><option value="">Select a volume</option>{#each candidates as item}<option value={item.volumeRef}>{item.label}{item.tagged ? '' : ' — untagged; verify manually'}{item.otherMappings.length ? ' — other mappings exist' : ''}</option>{/each}</select></label>
          </fieldset>
        </section>
      {/if}
      {#if selectedCandidate}
        <section class="card">
          <h2>3. Confirm removal</h2>
          <dl class="review">
            <div><dt>Volume</dt><dd>{selectedCandidate.label}</dd></div>
            <div><dt>Namespace</dt><dd>{selectedCandidate.namespace}</dd></div>
            <div><dt>Host group</dt><dd>{groups.find((group) => group.id === removeGroup)?.label || removeGroup}</dd></div>
          </dl>
          {#if !selectedCandidate.tagged}<p class="warning">This volume has no plugin tag. Verify independently that it belongs to this workflow.</p>{/if}
          {#if selectedCandidate.otherMappings.length}
            <p class="warning">Other mappings remain untouched. Array deletion is disabled.</p>
            <ul>{#each selectedCandidate.otherMappings as mapping}<li>Host/group reference: {mapping.target}</li>{/each}</ul>
          {/if}
          <p class="warning">Only this host group is unmapped. Controllers remain connected. Every PVE host must confirm namespace disappearance before the array volume is deleted or its metadata cleared. No automatic rollback.</p>
          <fieldset disabled={busy}>
            <label class="check"><input type="checkbox" bind:checked={deleteVolume} disabled={!canDelete} />Delete the array volume after verification</label>
            <p class="muted">{deleteVolume ? 'The array volume and its data will be deleted.' : 'The array volume remains in place, unmapped from this group, with metadata tags cleared. Its data is not erased.'}</p>
            <label>Type REMOVE to confirm <input bind:value={removalConfirmation} autocomplete="off" /></label>
            <button class="danger" disabled={removalConfirmation !== 'REMOVE'} onclick={() => run('Removing and verifying volume', async () => {
              try {
                const result = await call('/api/removal', { group: removeGroup, volumeRef: removalRef, deleteVolume, confirm: removalConfirmation });
                candidates = [];
                blocked = [];
                inspectionDone = false;
                removalRef = '';
                progress = null;
                show(result, result.alreadyRemoved ? 'The array volume was already absent; no changes were made.' : 'Removal completed. Review the verified actions below.');
              } finally {
                removalConfirmation = '';
              }
            })}>{deleteVolume ? 'Unmap and delete volume' : 'Unmap and clear metadata'}</button>
          </fieldset>
        </section>
      {/if}
    {/if}
  </main>
</div>

<style>
  :global(body) { margin: 0; background: #f4f6fa; color: #1c2a40; font: 15px/1.55 system-ui, sans-serif; }
  :global(*) { box-sizing: border-box; }
  header { background: #17283f; color: white; }
  .header-inner { max-width: 1080px; margin: auto; padding: 1rem 1.5rem; display: flex; justify-content: space-between; align-items: center; gap: 1rem; }
  .brand { color: white; border: 0; background: none; padding: 0; font-size: 1.4rem; font-weight: 750; text-align: left; }
  .brand span { display: block; font-size: .75rem; font-weight: 400; color: #c7d4e6; }
  nav { display: flex; gap: .35rem; }
  nav button { background: transparent; border-color: transparent; color: #d4dff0; }
  nav button.active { background: #30455f; color: white; }
  main { max-width: 1080px; margin: auto; padding: 1.5rem; }
  .lab-notice { border-left: 3px solid #bc812e; background: #fff8ea; padding: .65rem 1rem; color: #734f18; font-size: .85rem; }
  .page-heading { display: flex; justify-content: space-between; align-items: center; gap: 1rem; margin: 1.75rem 0; }
  .page-heading p { margin: .3rem 0 0; }
  .eyebrow { color: #56708b; text-transform: uppercase; letter-spacing: .09em; font-size: .75rem; font-weight: 700; margin: 0 0 .35rem; }
  h1 { font-size: 1.9rem; line-height: 1.25; margin: .4rem 0; }
  h2 { font-size: 1.15rem; margin: 0 0 .7rem; }
  p { margin: .7rem 0; }
  .muted, small, .footnote { color: #596b81; }
  .grid { display: grid; gap: 1.2rem; }
  .two { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .card { background: white; border: 1px solid #dce3ed; border-radius: 10px; padding: 1.4rem; margin-bottom: 1.2rem; min-width: 0; }
  .grid .card { margin-bottom: 0; }
  .card-heading { display: flex; justify-content: space-between; align-items: center; gap: .75rem; flex-wrap: wrap; }
  .card-heading h2 { margin: 0; }
  .endpoint-url { font-family: ui-monospace, monospace; font-size: .9rem; overflow-wrap: anywhere; margin: 1rem 0; }
  .badge { display: inline-block; font-size: .75rem; background: #eef2f7; color: #53657b; border-radius: 20px; padding: .25rem .65rem; }
  .healthy { background: #e5f4eb; color: #25603b; }
  .unhealthy { background: #fbe8e7; color: #953b36; }
  dl { margin: 0; }
  dl div { display: grid; grid-template-columns: 140px minmax(0, 1fr); gap: 1rem; border-top: 1px solid #edf0f5; padding: .65rem 0; }
  dt { color: #596b81; }
  dd { margin: 0; overflow-wrap: anywhere; }
  .review { margin: 1rem 0; background: #f8fafc; padding: .2rem 1rem; border-radius: 6px; }
  .section-title { margin: 1.7rem 0 1rem; }
  .workflow-number { font-size: .75rem; text-transform: uppercase; color: #58708c; letter-spacing: .07em; }
  .workflow-card h2 { margin-top: .5rem; }
  .workflow-card button { margin-top: .65rem; }
  .footnote { margin-top: 1.5rem; font-size: .8rem; }
  button { font: inherit; font-weight: 600; padding: .65rem 1rem; border: 1px solid #2b587d; border-radius: 6px; background: #2b587d; color: white; cursor: pointer; }
  button:hover:enabled { filter: brightness(.93); }
  button:disabled { opacity: .55; cursor: not-allowed; }
  button.secondary { background: white; color: #2b587d; border-color: #bacbda; }
  button.danger { background: #a33c35; border-color: #a33c35; }
  .text-button { border: 0; color: #2b587d; background: transparent; padding: .3rem 0; white-space: nowrap; }
  button:focus-visible, input:focus-visible, select:focus-visible, summary:focus-visible { outline: 3px solid #72add5; outline-offset: 3px; }
  fieldset { border: 0; padding: 0; margin: 0; min-width: 0; }
  label:not(.check) { display: block; margin: 1rem 0; font-weight: 600; }
  input:not([type=checkbox]), select { display: block; width: 100%; padding: .65rem .75rem; margin-top: .4rem; border: 1px solid #b9c6d6; border-radius: 6px; background: white; color: #1c2a40; font: inherit; }
  small { display: block; margin-top: .35rem; font-weight: 400; }
  .check { display: flex; gap: .65rem; align-items: center; margin: .85rem 0; }
  .check input { accent-color: #2b587d; width: 1rem; height: 1rem; }
  .node-list { display: flex; flex-wrap: wrap; gap: 0 1.5rem; }
  .derived { display: flex; flex-wrap: wrap; gap: 1rem 3rem; padding: 1rem; border-radius: 6px; background: #f0f5fa; color: #596b81; }
  .derived strong { display: block; color: #1c2a40; overflow-wrap: anywhere; }
  .actions { display: flex; flex-wrap: wrap; gap: .75rem; margin-top: 1.3rem; }
  .stepper { display: grid; grid-template-columns: repeat(4, 1fr); margin-bottom: 1.2rem; gap: .5rem; }
  .stepper button { background: #e9eef5; color: #53657b; font-size: .85rem; text-align: left; padding: .8rem; }
  .stepper button.current { background: #2b587d; color: white; }
  .stepper span { display: inline-flex; width: 1.5rem; height: 1.5rem; align-items: center; justify-content: center; margin-right: .4rem; border-radius: 50%; background: #ffffff40; }
  .step-footer { border-top: 1px solid #edf0f5; margin-top: 1.5rem; padding-top: 1rem; display: flex; gap: 1rem; justify-content: space-between; font-size: .8rem; }
  .notice { padding: 1rem; margin-bottom: 1rem; border-radius: 6px; overflow-wrap: anywhere; }
  .success { background: #e7f3ec; color: #26593b; }
  .error { background: #fce9e7; color: #8a2e29; }
  .warning { color: #835718; background: #fff8e9; border-radius: 5px; padding: .8rem; font-size: .9rem; }
  .service-error { color: #8a2e29; overflow-wrap: anywhere; font-size: .85rem; }
  .activity { color: #2b587d; padding: .6rem 0; }
  details { margin-top: .7rem; }
  summary { cursor: pointer; font-weight: 600; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 22rem; overflow: auto; font-size: .8rem; }
  .inspection-progress { background: #f0f5fa; margin-top: 1.2rem; padding: 1rem; border-radius: 6px; }
  .inspection-progress p { margin-bottom: 0; font-size: .85rem; overflow-wrap: anywhere; }
  progress { display: block; width: 100%; height: .75rem; margin: .8rem 0; accent-color: #2b587d; }
  .blockers { margin: 1rem 0; }
  .blockers ul { list-style: none; padding: 0; }
  .blockers li { border-left: 3px solid #d3aa6b; padding: .5rem .8rem; margin: .75rem 0; background: #fffbf3; }
  .blockers p { font-size: .85rem; margin: .2rem 0; overflow-wrap: anywhere; color: #6b5940; }
  @media (max-width: 720px) {
    .header-inner { flex-direction: column; align-items: flex-start; }
    main { padding: 1rem; }
    .page-heading { align-items: flex-start; flex-direction: column; }
    .two { grid-template-columns: 1fr; }
    .stepper { grid-template-columns: repeat(2, 1fr); }
    .step-footer { flex-direction: column; gap: .5rem; }
    .card { padding: 1rem; }
    dl div { grid-template-columns: 110px minmax(0, 1fr); gap: .5rem; }
  }
</style>
