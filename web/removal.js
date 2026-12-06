import { eui, required, volumeEui } from './api.js';

const ref = /^[A-Za-z0-9_-]{1,128}$/;
const nodeName = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const devicePath = /^\/dev\/[A-Za-z0-9_./:+-]+$/;

export function candidateInspectionServices(services, report) {
  const reads = new Map();
  function read(key, label, action) {
    if (!reads.has(key)) {
      const result = Promise.resolve().then(async () => {
        report(`Checking ${label}`);
        try {
          const value = await action();
          report(`Finished ${label}`);
          return value;
        } catch (error) {
          report(`Failed ${label}: ${error.message}`);
          throw new Error(`${label}: ${error.message}`);
        }
      });
      reads.set(key, result);
    }
    return reads.get(key);
  }
  return {
    san: (path) => read(`san:${path}`, `SANtricity GET ${path}`, () => services.san(path)),
    pve: (path) => read(`pve:${path}`, `PVE GET ${path}`, () => services.pve(path)),
    ssh: (node, command) => {
      const check = command.startsWith('lsblk') ? 'block-device tree'
        : command.includes('/sys/class/nvme-subsystem/') ? 'NVMe subsystem'
          : 'device path';
      return read(`ssh:${node}:${command}`, `SSH ${node} ${check}`, () => services.ssh(node, command));
    },
  };
}

export async function inspectCandidates(group, source, report) {
  required(group, 'host group reference', ref);
  let progress = { total: null, completed: 0, volume: null, detail: 'Loading host group' };
  const update = (detail) => {
    progress = { ...progress, detail };
    report(progress);
  };
  const services = candidateInspectionServices(source, update);
  const groups = await services.san('/host-groups');
  if (!Array.isArray(groups) || !groups.some((item) => item.clusterRef === group)) {
    throw new Error('Host group no longer exists');
  }
  const volumes = await services.san('/volumes');
  const mappings = await services.san('/volume-mappings');
  if (!Array.isArray(volumes)) throw new Error('Invalid volume response');
  const mapped = volumes.filter((volume) => {
    const volumeRef = required(volume.volumeRef || volume.id, 'volume reference', ref);
    if (!mappingsForVolume(mappings, volumeRef, group).selected.length) return false;
    const plugin = Array.isArray(volume.metaTags) && volume.metaTags.find((tag) => tag.key === 'plugin');
    return !plugin || plugin.value === 'santricity_lvm';
  });
  progress = { ...progress, total: mapped.length };
  update(`Inspecting ${mapped.length} mapped volumes`);
  const candidates = [];
  const blocked = [];
  for (const volume of mapped) {
    const volumeRef = volume.volumeRef || volume.id;
    const label = volume.name || volume.label || volumeRef;
    progress = { ...progress, volume: label };
    update(`Inspecting volume ${label}`);
    let blockedReason;
    try {
      const inspection = await inspectVolume(volume, group, services);
      const tagged = Array.isArray(volume.metaTags) && volume.metaTags.some((tag) => tag.key === 'plugin');
      candidates.push({ volumeRef, label, namespace: inspection.namespace, tagged, otherMappings: inspection.mappings.other });
    } catch (error) {
      blocked.push({ volumeRef, label, reason: error.message });
      blockedReason = error.message;
    }
    progress = { ...progress, completed: progress.completed + 1 };
    update(blockedReason ? `Volume ${label} blocked: ${blockedReason}` : `Volume ${label} passed inspection`);
  }
  progress = { ...progress, volume: null };
  update('Inspection complete');
  return { candidates, blocked };
}

export function mappingsForVolume(mappings, volumeRef, group) {
  if (!Array.isArray(mappings)) throw new Error('Invalid volume mapping response');
  const selected = [];
  const other = [];
  for (const mapping of mappings) {
    const mappedVolume = mapping.volumeRef || mapping.mappableObjectId || mapping.mappableObjectRef || mapping.mappableObject;
    if (typeof mappedVolume !== 'string' || !mappedVolume) throw new Error('Cannot identify a mapped volume');
    if (mappedVolume !== volumeRef) continue;
    const target = mapping.targetId || mapping.clusterRef || mapping.hostRef || mapping.mapRef;
    if (typeof target !== 'string' || !target) throw new Error(`Cannot identify mapping target for ${volumeRef}`);
    const id = required(mapping.lunMappingRef || mapping.mappingRef || mapping.id, 'mapping reference', ref);
    (target === group ? selected : other).push({ id, target });
  }
  return { selected, other };
}

export function subsystemCommand(namespace) {
  const device = `/dev/disk/by-id/nvme-${eui(namespace)}`;
  return `set -eu
device='${device}'
test -b "$device" || { echo 'Namespace is not present' >&2; exit 1; }
name=$(basename "$(readlink -f "$device")")
block=$(readlink -f "/sys/class/block/$name")
found=0
controllers=''
for sub in /sys/class/nvme-subsystem/nvme-subsys*; do
  test -r "$sub/subsysnqn" || continue
  subpath=$(readlink -f "$sub")
  match=0
  case "$block" in "$subpath"/*) match=1 ;; esac
  for ctrl in "$sub"/nvme[0-9]*; do
    test -r "$ctrl/transport" || continue
    ctrlpath=$(readlink -f "$ctrl")
    case "$block" in "$ctrlpath"/*) match=1 ;; esac
  done
  test "$match" = 1 || continue
  found=$((found + 1))
  count=0
  for ctrl in "$sub"/nvme[0-9]*; do
    test -r "$ctrl/transport" || continue
    test "$(cat "$ctrl/transport")" = rdma || { echo 'Subsystem has a non-RDMA controller' >&2; exit 1; }
    test "$(cat "$ctrl/state")" = live || { echo 'Subsystem controller is not live' >&2; exit 1; }
    count=$((count + 1))
    controllers="$controllers /dev/\${ctrl##*/}"
  done
  test "$count" -gt 0 || { echo 'Cannot identify subsystem controllers' >&2; exit 1; }
done
test "$found" = 1 || { echo 'Cannot identify exactly one NVMe subsystem' >&2; exit 1; }
printf "%s\\n" "$controllers"`;
}

export function rescanCommand(namespace, device, controllers) {
  const byId = `/dev/disk/by-id/nvme-${eui(namespace)}`;
  required(device, 'namespace device', /^\/dev\/nvme\d+n\d+$/);
  if (!Array.isArray(controllers) || !controllers.length || new Set(controllers).size !== controllers.length) {
    throw new Error('Cannot identify unique subsystem controllers to rescan');
  }
  for (const controller of controllers) required(controller, 'NVMe controller', /^\/dev\/nvme\d+$/);
  return `set -eu
${controllers.map((controller) => `nvme ns-rescan ${controller} >/dev/null`).join('\n')}
udevadm settle --timeout=10
attempt=0
while test "$attempt" -lt 10; do
  if test ! -e '${byId}' && test ! -L '${byId}' && test ! -e '/sys/class/block/${device.slice('/dev/'.length)}'; then
    echo 'Namespace removal verified'
    exit 0
  fi
  attempt=$((attempt + 1))
  sleep 1
done
echo 'Namespace is still present after unmapping and rescan' >&2
exit 1`;
}

function assertUnusedBlockTree(tree, node) {
  if (!tree || !Array.isArray(tree.blockdevices) || tree.blockdevices.length !== 1) {
    throw new Error(`Invalid block-device response from ${node}`);
  }
  const disk = tree.blockdevices[0];
  if (!disk || typeof disk.path !== 'string' || !Array.isArray(disk.mountpoints) ||
      disk.mountpoints.some((item) => item !== null && typeof item !== 'string') ||
      (disk.fstype !== null && typeof disk.fstype !== 'string') ||
      typeof disk.type !== 'string' || (disk.children !== undefined && !Array.isArray(disk.children))) {
    throw new Error(`Incomplete block-device response from ${node}`);
  }
  if (disk.type !== 'disk' || disk.fstype || disk.mountpoints.some(Boolean) || (disk.children && disk.children.length)) {
    throw new Error(`Namespace on ${node} has a filesystem, partition, mount, or dependent block device`);
  }
  return disk.path;
}

async function inspectGuestConfigs(node, diskPath, storageNames, { pve, ssh }) {
  for (const kind of ['qemu', 'lxc']) {
    const base = `/nodes/${encodeURIComponent(node)}/${kind}`;
    const guests = await pve(base);
    if (!Array.isArray(guests)) throw new Error(`Invalid ${kind} inventory from ${node}`);
    for (const guest of guests) {
      if (!Number.isSafeInteger(guest.vmid) || guest.vmid < 1) throw new Error(`Invalid ${kind} ID on ${node}`);
      const guestPath = `${base}/${guest.vmid}`;
      const snapshots = await pve(`${guestPath}/snapshot`);
      if (!Array.isArray(snapshots)) throw new Error(`Invalid snapshot inventory for ${kind} ${guest.vmid} on ${node}`);
      const configs = [{ label: 'configuration', data: await pve(`${guestPath}/config`) }];
      for (const snapshot of snapshots) {
        if (typeof snapshot.name !== 'string' || !snapshot.name) throw new Error(`Invalid snapshot for ${kind} ${guest.vmid} on ${node}`);
        if (snapshot.name === 'current') continue;
        configs.push({ label: `snapshot ${snapshot.name}`, data: await pve(`${guestPath}/snapshot/${encodeURIComponent(snapshot.name)}/config`) });
      }
      for (const config of configs) {
        if (!config.data || typeof config.data !== 'object' || Array.isArray(config.data)) {
          throw new Error(`Invalid ${kind} ${guest.vmid} ${config.label} on ${node}`);
        }
        for (const [key, value] of Object.entries(config.data)) {
          if (!/^(?:(?:ide|sata|scsi|virtio|unused|efidisk|tpmstate|mp)\d+|rootfs)$/.test(key) || typeof value !== 'string') continue;
          const source = value.split(',')[0].replace(/^file=/, '');
          const storage = /^([A-Za-z0-9_.-]+):/.exec(source);
          if (storage && !storageNames.has(storage[1])) {
            throw new Error(`${kind} ${guest.vmid} ${config.label} references missing storage ${storage[1]} on ${node}`);
          }
          if (source.startsWith('/dev/')) {
            if (!devicePath.test(source)) throw new Error(`Invalid device in ${kind} ${guest.vmid} ${config.label} on ${node}`);
            const resolved = (await ssh(node, `test -b '${source}' && readlink -e -- '${source}'`)).stdout;
            if (!devicePath.test(resolved)) throw new Error(`Cannot resolve ${source} in ${kind} ${guest.vmid} ${config.label} on ${node}`);
            if (resolved === diskPath) throw new Error(`${kind} ${guest.vmid} ${config.label} references the namespace on ${node}`);
          }
        }
      }
    }
  }
}

async function inspectNode(node, namespace, storageNames, services) {
  const { pve, ssh } = services;
  const path = `/nodes/${encodeURIComponent(node)}`;
  const device = `/dev/disk/by-id/nvme-${namespace}`;
  const canonical = (await ssh(node, `test -b ${device} && readlink -e -- ${device}`)).stdout;
  if (!/^\/dev\/nvme\d+n\d+$/.test(canonical)) {
    throw new Error(`Cannot resolve namespace ${namespace} to an NVMe block device on ${node}`);
  }
  const disks = await pve(`${path}/disks/list`);
  if (!Array.isArray(disks)) throw new Error(`Invalid disk inventory from ${node}`);
  const matches = disks.filter((disk) => disk.devpath === canonical ||
    (typeof disk.wwn === 'string' && disk.wwn.toLowerCase() === namespace));
  const used = matches.find((disk) => disk.used);
  if (used) throw new Error(`Namespace on ${node} is in use: ${used.used}`);
  const block = await ssh(node, `lsblk -J -p --tree -o PATH,TYPE,FSTYPE,MOUNTPOINTS ${device}`);
  let tree;
  try {
    tree = JSON.parse(block.stdout);
  } catch {
    throw new Error(`Invalid lsblk JSON from ${node}`);
  }
  const diskPath = assertUnusedBlockTree(tree, node);
  if (diskPath !== canonical) {
    throw new Error(`Namespace device identity is inconsistent on ${node}`);
  }
  const groups = await pve(`${path}/disks/lvm`);
  if (!groups || !Array.isArray(groups.children)) throw new Error(`Invalid LVM inventory from ${node}`);
  for (const group of groups.children) {
    if (!Array.isArray(group.children)) throw new Error(`Incomplete VG inventory from ${node}`);
    for (const pv of group.children) {
      if (typeof pv.name !== 'string' || !devicePath.test(pv.name)) throw new Error(`Invalid PV path in ${node} LVM inventory`);
      const pvPath = (await ssh(node, `test -b '${pv.name}' && readlink -e -- '${pv.name}'`)).stdout;
      if (!devicePath.test(pvPath)) throw new Error(`Cannot resolve PV ${pv.name} on ${node}`);
      if (pvPath === canonical) throw new Error(`Namespace on ${node} belongs to VG ${group.name || '(unnamed)'}`);
    }
  }
  await inspectGuestConfigs(node, canonical, storageNames, services);
  const result = await ssh(node, subsystemCommand(namespace));
  const controllers = result.stdout.trim().split(/\s+/);
  rescanCommand(namespace, canonical, controllers);
  return { node, device: canonical, controllers };
}

export async function inspectVolume(volume, group, { san, pve, ssh }) {
  const volumeRef = required(volume?.volumeRef || volume?.id, 'volume reference', ref);
  const namespace = volumeEui(volume.extendedUniqueIdentifier);
  if (!namespace) throw new Error(`Volume ${volumeRef} has no valid namespace EUI`);
  const mappings = mappingsForVolume(await san('/volume-mappings'), volumeRef, group);
  if (!mappings.selected.length) throw new Error(`Volume ${volumeRef} is not mapped to the selected host group`);
  const storages = await pve('/storage');
  if (!Array.isArray(storages)) throw new Error('Invalid PVE storage response');
  if (storages.some((storage) => typeof storage.storage !== 'string' || !storage.storage)) throw new Error('Incomplete PVE storage configuration');
  const volumeLabel = volume.name || volume.label;
  const matchingStorage = storages.find((storage) =>
    String(storage.santricity_namespace_eui || '').toLowerCase() === namespace ||
    (typeof storage.base === 'string' && storage.base.toLowerCase().includes(namespace)) ||
    (volumeLabel && (storage.storage === `${volumeLabel}-lvm` || storage.vgname === `${volumeLabel}-vg`)));
  if (matchingStorage) throw new Error(`PVE storage ${matchingStorage.storage} still references this volume`);
  const nodes = await pve('/nodes');
  if (!Array.isArray(nodes) || !nodes.length || nodes.some((node) => node.status !== 'online')) {
    throw new Error('All PVE nodes must be online before removal');
  }
  const hosts = [];
  for (const node of nodes) {
    required(node.node, 'node name', nodeName);
    hosts.push(await inspectNode(node.node, namespace, new Set(storages.map((storage) => storage.storage)), { pve, ssh }));
  }
  return { volumeRef, namespace, nodes: nodes.map((node) => node.node), hosts, mappings };
}

export async function removeVolume(volumeRef, group, deleteVolume, services) {
  required(volumeRef, 'volume reference', ref);
  required(group, 'host group reference', ref);
  if (typeof deleteVolume !== 'boolean') throw new Error('Choose whether to delete the volume');
  const volumes = await services.san('/volumes');
  if (!Array.isArray(volumes)) throw new Error('Invalid volume response');
  if (!volumes.some((item) => (item.volumeRef || item.id) === volumeRef)) {
    return { alreadyRemoved: true, completed: [], otherMappings: [] };
  }
  const volume = await services.san(`/volumes/${encodeURIComponent(volumeRef)}`);
  if (!volume) throw new Error('Volume no longer exists; inspect the array before retrying');
  const inspection = await inspectVolume(volume, group, services);
  if (inspection.volumeRef !== volumeRef) throw new Error('SANtricity returned a different volume');
  if (deleteVolume && inspection.mappings.other.length) {
    throw new Error('Volume has other mappings; remove them manually before deleting it');
  }
  const completed = [];
  try {
    const mappings = mappingsForVolume(await services.san('/volume-mappings'), volumeRef, group);
    if (deleteVolume && mappings.other.length) throw new Error('Volume has other mappings');
    if (!mappings.selected.length) throw new Error('Selected mapping disappeared; inspect the array');
    for (const mapping of mappings.selected) {
      await services.san(`/volume-mappings/${encodeURIComponent(mapping.id)}`, { method: 'DELETE' });
      completed.push(`unmapped ${mapping.id}`);
    }
    const remaining = mappingsForVolume(await services.san('/volume-mappings'), volumeRef, group);
    if (remaining.selected.length) throw new Error('Volume is still mapped to the selected host group');
    if (deleteVolume && remaining.other.length) throw new Error('Volume still has other mappings');
    for (const host of inspection.hosts) {
      const result = await services.ssh(host.node, rescanCommand(inspection.namespace, host.device, host.controllers));
      if (result.stdout.trim() !== 'Namespace removal verified') {
        throw new Error(`Cannot verify namespace removal on ${host.node}`);
      }
      completed.push(`verified namespace removal on ${host.node}`);
    }
    if (deleteVolume) {
      if (remaining.other.length) throw new Error('Volume still has other mappings');
      await services.san(`/volumes/${encodeURIComponent(volumeRef)}`, { method: 'DELETE' });
      completed.push('deleted volume');
      const volumesAfter = await services.san('/volumes');
      if (!Array.isArray(volumesAfter) || volumesAfter.some((item) => (item.volumeRef || item.id) === volumeRef)) {
        throw new Error('Cannot verify that the volume was deleted');
      }
    } else {
      await services.san(`/volumes/${encodeURIComponent(volumeRef)}`, { method: 'POST', body: { metaTags: [] } });
      completed.push('cleared metadata');
      const updated = await services.san(`/volumes/${encodeURIComponent(volumeRef)}`);
      if (!Array.isArray(updated?.metaTags) || updated.metaTags.length) throw new Error('Cannot verify that metadata was cleared');
    }
    return { completed, otherMappings: remaining.other };
  } catch (error) {
    throw new Error(`Removal stopped. Confirmed changes: ${completed.length ? completed.join(', ') : 'none'}. ${error.message}. The failed action may have completed; inspect all nodes and the array before retrying.`);
  }
}
