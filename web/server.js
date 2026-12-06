import express from 'express';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { arraySerial, connectionStatus, connectNodes, discoveryPortals, endpointOrigin, eui, requestJson, required, volumeEui, volumeName, volumeNames, volumeSize } from './api.js';
import { inspectCandidates, mappingsForVolume, removeVolume } from './removal.js';

const execFileAsync = promisify(execFile);
const app = express();
const port = Number(process.env.PORT || 3000);
const sanUrl = process.env.SANTRICITY_URL;
const pveUrl = process.env.PVE_URL;
const system = process.env.SANTRICITY_SYSTEM_ID || '1';
const insecureSan = process.env.SANTRICITY_INSECURE === '1';
const insecurePve = process.env.PVE_INSECURE === '1';
const maxVolumeSize = process.env.MAX_VOLUME_SIZE_GIB === undefined ? 65536 : Number(process.env.MAX_VOLUME_SIZE_GIB);
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const ref = /^[A-Za-z0-9_-]{1,128}$/;

app.use((req, res, next) => {
  if (req.headers.host !== `127.0.0.1:${port}`) return res.status(403).json({ error: 'Invalid host' });
  if (req.method !== 'GET' && req.headers.origin !== `http://127.0.0.1:${port}`) {
    return res.status(403).json({ error: 'Invalid origin' });
  }
  next();
});
app.use(express.json({ limit: '16kb' }));

function san(pathname, options = {}) {
  if (!sanUrl || !process.env.SANTRICITY_USERNAME || !process.env.SANTRICITY_PASSWORD) {
    throw new Error('Configure SANTRICITY_URL, SANTRICITY_USERNAME and SANTRICITY_PASSWORD');
  }
  const systemId = required(system, 'SANtricity system ID', ref);
  return requestJson(sanUrl, `/devmgr/v2/storage-systems/${systemId}${pathname}`, {
    ...options,
    insecure: insecureSan,
    service: 'SANtricity',
    headers: { Authorization: `Basic ${Buffer.from(`${process.env.SANTRICITY_USERNAME}:${process.env.SANTRICITY_PASSWORD}`).toString('base64')}` },
  });
}

async function pve(pathname, options = {}) {
  if (!pveUrl || !process.env.PVE_TOKEN_ID || !process.env.PVE_TOKEN_SECRET) {
    throw new Error('Configure PVE_URL, PVE_TOKEN_ID and PVE_TOKEN_SECRET');
  }
  const result = await requestJson(pveUrl, `/api2/json${pathname}`, {
    ...options,
    insecure: insecurePve,
    service: 'PVE',
    headers: { Authorization: `PVEAPIToken ${process.env.PVE_TOKEN_ID}=${process.env.PVE_TOKEN_SECRET}` },
  });
  if (!result || !Object.hasOwn(result, 'data')) throw new Error('Invalid PVE API response');
  return result.data;
}

function route(handler) {
  return (req, res) => Promise.resolve().then(() => handler(req)).then((data) => res.json({ data }))
    .catch((error) => res.status(400).json({ error: error.message }));
}

app.get('/api/pools', route(async () => {
  const pools = await san('/storage-pools');
  if (!Array.isArray(pools)) throw new Error('Invalid storage pool response');
  return pools.map((pool) => ({ id: pool.volumeGroupRef, label: pool.label, raidLevel: pool.raidLevel }));
}));

app.get('/api/array', route(async () => {
  const systemInfo = await san('');
  return { serial: arraySerial(systemInfo?.chassisSerialNumber) };
}));

app.get('/api/groups', route(async () => {
  const groups = await san('/host-groups');
  if (!Array.isArray(groups)) throw new Error('Invalid host group response');
  return groups.map((group) => ({ id: group.clusterRef, label: group.label || group.hostGroupLabel || group.name }));
}));

app.get('/api/nodes', route(async () => {
  const nodes = await pve('/nodes');
  if (!Array.isArray(nodes)) throw new Error('Invalid PVE node response');
  return nodes.map((node) => ({ name: node.node, status: node.status }));
}));

app.get('/api/config', route(() => {
  volumeSize(1, maxVolumeSize);
  return {
    maxVolumeSizeGiB: maxVolumeSize,
    santricity: { endpoint: endpointOrigin(sanUrl), systemId: system, tlsVerified: !insecureSan },
    pve: { endpoint: endpointOrigin(pveUrl), tlsVerified: !insecurePve },
  };
}));

app.get('/api/status', route(() => connectionStatus({ san, pve })));

app.post('/api/volume', route(async (req) => {
  const name = volumeName(req.body.name);
  const pool = required(req.body.pool, 'pool ID', ref);
  const size = volumeSize(req.body.size, maxVolumeSize);
  const { storage, vg } = volumeNames(name);
  const configured = await pve('/storage');
  if (!Array.isArray(configured)) throw new Error('Invalid PVE storage response');
  if (configured.some((item) => item.storage === storage || item.vgname === vg)) {
    throw new Error(`PVE storage ${storage} or volume group ${vg} already exists`);
  }
  const nodes = await pve('/nodes');
  if (!Array.isArray(nodes) || !nodes.length || nodes.some((node) => node.status !== 'online')) {
    throw new Error('All PVE nodes must be online to check volume group names');
  }
  for (const node of nodes) {
    const nodeName = required(node.node, 'node name', identifier);
    const groups = await pve(`/nodes/${encodeURIComponent(nodeName)}/scan/lvm`);
    if (!Array.isArray(groups)) throw new Error(`Invalid LVM scan response from ${nodeName}`);
    if (groups.some((item) => item.vg === vg)) throw new Error(`Volume group ${vg} already exists on ${nodeName}`);
  }
  const pools = await san('/storage-pools');
  if (!Array.isArray(pools)) throw new Error('Invalid storage pool response');
  const selectedPool = pools.find((item) => item.volumeGroupRef === pool);
  if (!selectedPool) throw new Error('Pool no longer exists');
  if (typeof selectedPool.label !== 'string' || !selectedPool.label) throw new Error('Pool has no name');
  const volumes = await san('/volumes');
  if (!Array.isArray(volumes)) throw new Error('Invalid volume response');
  if (volumes.some((item) => item.label === name || item.name === name)) {
    throw new Error('A volume with this name already exists; inspect it before retrying');
  }
  const volume = await san('/volumes', { method: 'POST', body: {
    name, poolId: pool, size, sizeUnit: 'gb',
    metaTags: [
      { key: 'plugin', value: 'santricity_lvm' },
      { key: 'protocol', value: 'nvme_roce' },
      { key: 'storage_pool', value: selectedPool.label },
    ],
  } });
  if (!volume?.volumeRef) throw new Error('Volume creation returned no volumeRef; inspect the array before retrying');
  return {
    volumeRef: volume.volumeRef,
    wwn: volume.wwn || volume.worldWideName || '',
    eui: volumeEui(volume.extendedUniqueIdentifier),
  };
}));

app.post('/api/map', route(async (req) => {
  const volumeRef = required(req.body.volumeRef, 'volume reference', ref);
  const group = required(req.body.group, 'host group reference', ref);
  const groups = await san('/host-groups');
  if (!Array.isArray(groups) || !groups.some((item) => item.clusterRef === group)) throw new Error('Host group no longer exists');
  const mappings = mappingsForVolume(await san('/volume-mappings'), volumeRef, group);
  if (mappings.selected.length) return { alreadyMapped: true, mappings: mappings.selected };
  return san('/volume-mappings', { method: 'POST', body: { mappableObjectId: volumeRef, targetId: group } });
}));

async function checkNodes(nodes) {
  if (!Array.isArray(nodes) || !nodes.length || new Set(nodes).size !== nodes.length) throw new Error('Select at least one PVE node');
  const available = await pve('/nodes');
  if (!Array.isArray(available)) throw new Error('Invalid PVE node response');
  for (const node of nodes) {
    required(node, 'node name', identifier);
    if (!available.some((item) => item.node === node && item.status === 'online')) throw new Error(`Node ${node} is not online`);
  }
}

async function ssh(node, command) {
  const user = required(process.env.PVE_SSH_USER || 'root', 'SSH user', /^[a-z_][a-z0-9_-]*$/i);
  const args = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10'];
  if (process.env.PVE_SSH_KEY) args.push('-i', process.env.PVE_SSH_KEY);
  args.push(`${user}@${node}`, command);
  try {
    const result = await execFileAsync('ssh', args, { timeout: 60000, maxBuffer: 1024 * 1024 });
    return { stdout: result.stdout.trim(), stderr: result.stderr.trim() };
  } catch (error) {
    throw new Error(`SSH command on ${node} failed: ${(error.stderr || error.message).trim()}`);
  }
}

app.post('/api/connect', route(async (req) => {
  const namespace = eui(req.body.eui);
  const portals = discoveryPortals(req.body.portal);
  const nodes = await pve('/nodes');
  if (!Array.isArray(nodes) || !nodes.length) throw new Error('Invalid PVE node response');
  for (const node of nodes) required(node.node, 'node name', identifier);
  const results = await connectNodes(nodes.filter((node) => node.status === 'online').map((node) => node.node), portals, namespace, ssh);
  for (const node of nodes.filter((item) => item.status !== 'online')) {
    results.push({ node: node.node, portals: [], verification: { ok: false, error: 'PVE node is not online' } });
  }
  return results;
}));

app.post('/api/storage', route(async (req) => {
  const nodes = req.body.nodes;
  const namespace = eui(req.body.eui);
  const volumeRef = required(req.body.volumeRef, 'volume reference', ref);
  const volume = await san(`/volumes/${encodeURIComponent(volumeRef)}`);
  const name = volumeName(volume?.name || volume?.label);
  const { storage, vg } = volumeNames(name);
  const arrayEui = volumeEui(volume?.extendedUniqueIdentifier);
  if (arrayEui && arrayEui !== namespace) {
    throw new Error('Volume reference and namespace EUI do not match');
  }
  const serial = arraySerial(req.body.serial);
  if (req.body.confirm !== 'INITIALIZE') throw new Error('Type INITIALIZE to confirm the destructive LVM operation');
  await checkNodes(nodes);
  for (const node of nodes) {
    await ssh(node, `test -b /dev/disk/by-id/nvme-${namespace}`);
    const groups = await pve(`/nodes/${encodeURIComponent(node)}/scan/lvm`);
    if (!Array.isArray(groups)) throw new Error(`Invalid LVM scan response from ${node}`);
    if (groups.some((item) => item.vg === vg)) throw new Error(`Volume group ${vg} already exists on ${node}`);
  }
  const configured = await pve('/storage');
  if (!Array.isArray(configured)) throw new Error('Invalid PVE storage response');
  if (configured.some((item) => item.storage === storage || item.vgname === vg || item.santricity_namespace_eui === namespace)) {
    throw new Error('Storage, volume group or namespace is already configured; inspect before retrying');
  }
  return pve('/storage', {
    method: 'POST',
    body: { type: 'santricity_lvm', storage, vgname: vg, array_serial: serial, nodes: nodes.join(','), shared: 1, content: 'images,rootdir', santricity_namespace_eui: namespace, santricity_initialize: 1 },
  });
}));

async function checkGroup(group, request = san) {
  required(group, 'host group reference', ref);
  const groups = await request('/host-groups');
  if (!Array.isArray(groups) || !groups.some((item) => item.clusterRef === group)) {
    throw new Error('Host group no longer exists');
  }
}

function scanCandidates(group, onProgress = () => {}) {
  return inspectCandidates(group, { san, pve, ssh }, (progress) => {
    console.log(`[Removal candidates ${group}] ${progress.detail}`);
    onProgress(progress);
  });
}

app.post('/api/removal/candidates', route((req) => scanCandidates(req.body.group)));

app.post('/api/removal/candidates/stream', async (req, res) => {
  const send = (event) => {
    if (res.destroyed) throw new Error('Candidate inspection client disconnected');
    res.write(`${JSON.stringify(event)}\n`);
  };
  try {
    required(req.body.group, 'host group reference', ref);
    res.set({ 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    const data = await scanCandidates(req.body.group, (progress) => send({ type: 'progress', data: progress }));
    send({ type: 'result', data });
    res.end();
  } catch (error) {
    if (res.destroyed) return;
    if (!res.headersSent) res.status(400).json({ error: error.message });
    else {
      send({ type: 'error', error: error.message });
      res.end();
    }
  }
});

let removalInProgress = false;
app.post('/api/removal', route(async (req) => {
  if (req.body.confirm !== 'REMOVE') throw new Error('Type REMOVE to confirm removal');
  if (removalInProgress) throw new Error('Another removal is already in progress');
  removalInProgress = true;
  try {
    await checkGroup(req.body.group);
    return await removeVolume(req.body.volumeRef, req.body.group, req.body.deleteVolume, { san, pve, ssh });
  } finally {
    removalInProgress = false;
  }
}));

const dist = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dist');
app.use(express.static(dist));
app.listen(port, '127.0.0.1', () => console.log(`SANmox prototype: http://127.0.0.1:${port}`));
