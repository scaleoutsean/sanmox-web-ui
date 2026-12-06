import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { arraySerial, connectionStatus, connectCommand, connectNodes, discoveryPortals, endpointOrigin, eui, requestJson, volumeEui, volumeName, volumeNames, volumeSize } from './api.js';
import { candidateInspectionServices, inspectCandidates, inspectVolume, mappingsForVolume, removeVolume, rescanCommand, subsystemCommand } from './removal.js';
import { readInspectionStream } from './src/api.js';

test('array serial trims padding and preserves leading zeroes', () => {
  assert.equal(arraySerial('031541000908    '), '031541000908');
  for (const value of [undefined, '', '   ', 123, 'bad serial']) {
    assert.throws(() => arraySerial(value), /Invalid SANtricity chassis serial number/);
  }
});

test('dashboard endpoints expose only HTTPS origins, never URL credentials or query strings', () => {
  assert.equal(endpointOrigin('https://user:secret@array.example:8447/api?token=secret'), 'https://array.example:8447');
  assert.equal(endpointOrigin(undefined), null);
  assert.throws(() => endpointOrigin('http://array.example'), /HTTPS/);
});

test('connection status reports independent service failures without claiming both are connected', async () => {
  const status = await connectionStatus({
    san: async () => { throw new Error('SANtricity is offline'); },
    pve: async (path) => path === '/cluster/status'
      ? [{ type: 'cluster', name: 'lab' }]
      : [{ status: 'online' }, { status: 'offline' }],
  });
  assert.deepEqual(status.santricity, { ok: false, error: 'SANtricity is offline' });
  assert.deepEqual(status.pve, { ok: true, name: 'lab', nodes: 2, online: 1 });
});

test('namespace EUI accepts only nonzero stable identifiers', () => {
  assert.equal(eui('EUI.0123456789ABCDEF'), 'eui.0123456789abcdef');
  assert.throws(() => eui('eui.0000000000000000'), /Invalid/);
  assert.throws(() => eui('eui.0123456789abcdef;id'), /Invalid/);
});

test('volume EUI is derived only from valid nonzero extended identifiers', () => {
  assert.equal(volumeEui('0000123D6B128B0DD039EA0000493A9C'), 'eui.0000123d6b128b0dd039ea0000493a9c');
  assert.equal(volumeEui('0123456789ABCDEF'), 'eui.0123456789abcdef');
  for (const value of [undefined, '', '0'.repeat(32), 'not-a-hex-value', 'eui.0123456789abcdef']) {
    assert.equal(volumeEui(value), null);
  }
});

test('connection command rejects untrusted shell input and targets the requested portal', () => {
  const cmd = connectCommand('192.0.2.10');
  assert.match(cmd, /getent ahostsv4 '192\.0\.2\.10'/);
  assert.match(cmd, /traddr=\$address,/);
  assert.match(cmd, /nvme ns-rescan/);
  assert.throws(() => connectCommand('192.0.2.10;id'), /valid IPv4 addresses/);
});

test('portal lists accept at most two IPv4 addresses or FQDNs', () => {
  assert.deepEqual(discoveryPortals('192.0.2.1, storage.example.com'), ['192.0.2.1', 'storage.example.com']);
  assert.deepEqual(discoveryPortals('192.0.2.1,192.0.2.1'), ['192.0.2.1']);
  for (const value of ['', '192.0.2.1,', '192.0.2.1,192.0.2.2,192.0.2.3', '192.0.2.1,192.0.2.2;id', '0.0.0.0', '::1', '999.1.1.1', '-bad.example.com']) {
    assert.throws(() => discoveryPortals(value), /valid/);
  }
});

test('volume name and size enforce their limits and derive PVE names', () => {
  assert.equal(volumeName('a'.repeat(32)), 'a'.repeat(32));
  assert.deepEqual(volumeNames('volume1'), { storage: 'volume1-lvm', vg: 'volume1-vg' });
  for (const value of ['', 'a'.repeat(33), 'name-with-dash', 'bad;id']) assert.throws(() => volumeName(value), /Invalid/);
  assert.equal(volumeSize(65536, 65536), 65536);
  for (const value of [0, -1, 1.5, 65537, 'NaN', [1], '']) assert.throws(() => volumeSize(value, 65536), /Size/);
  assert.throws(() => volumeSize(1, NaN), /configuration/);
});

test('every node attempts every portal and reports failures and namespace paths separately', async () => {
  const calls = [];
  const ssh = async (node, command) => {
    calls.push({ node, command });
    if (command.includes('echo absent')) return { stdout: 'absent', stderr: '' };
    if (node === 'node1' && command.includes("ahostsv4 '192.0.2.1'")) throw new Error('portal unavailable');
    return { stdout: command.includes('list-subsys') ? 'nvme-subsys0' : '', stderr: '' };
  };
  const result = await connectNodes(
    ['node1', 'node2'], ['192.0.2.1', '192.0.2.2'], 'eui.0123456789abcdef', ssh,
  );
  assert.equal(calls.length, 8);
  assert.match(calls[1].command, /ahostsv4 '192\.0\.2\.1'/);
  assert.match(calls[2].command, /ahostsv4 '192\.0\.2\.2'/);
  assert.match(calls[3].command, /nvme list-subsys/);
  assert.equal(result[0].portals[0].ok, false);
  assert.equal(result[0].portals[1].ok, true);
  assert.equal(result[0].verification.paths, 'nvme-subsys0');
  assert.equal(result[1].portals.length, 2);
  assert.equal(result[1].verification.ok, true);
});

test('an already connected namespace is inspected without reconnecting', async () => {
  const calls = [];
  const result = await connectNodes(['node1'], ['storage.example.com'], 'eui.0123456789abcdef', async (_node, command) => {
    calls.push(command);
    return { stdout: command.includes('echo absent') ? 'present' : 'subsystem paths', stderr: '' };
  });
  assert.equal(result[0].alreadyConnected, true);
  assert.equal(result[0].verification.ok, true);
  assert.ok(calls.every((command) => !command.includes('connect-all')));
});

function removalFixture() {
  const volume = { volumeRef: 'vol1', name: 'data1', extendedUniqueIdentifier: '0123456789abcdef', metaTags: [{ key: 'plugin', value: 'santricity_lvm' }] };
  const mappings = [{ volumeRef: 'vol1', mapRef: 'group1', lunMappingRef: 'map1' }];
  const changes = [];
  let deleted = false;
  const services = {
    async san(path, options = {}) {
      if (options.method) {
        changes.push([path, options]);
        if (path === '/volume-mappings/map1' && options.method === 'DELETE') mappings.splice(0, 1);
        if (path === '/volumes/vol1' && options.method === 'DELETE') deleted = true;
        if (path === '/volumes/vol1' && options.method === 'POST') volume.metaTags = [];
        return null;
      }
      if (path === '/volumes') return deleted ? [] : [volume];
      if (path === '/host-groups') return [{ clusterRef: 'group1' }];
      if (path === '/volumes/vol1') return volume;
      if (path === '/volume-mappings') return mappings;
      throw new Error(`Unexpected SAN path ${path}`);
    },
    async pve(path) {
      if (path === '/storage') return [];
      if (path === '/nodes') return [{ node: 'node1', status: 'online' }];
      if (path === '/nodes/node1/disks/list') return [{ wwn: 'eui.0123456789abcdef', devpath: '/dev/nvme0n1' }];
      if (path === '/nodes/node1/disks/lvm') return { children: [] };
      if (path === '/nodes/node1/qemu' || path === '/nodes/node1/lxc') return [];
      throw new Error(`Unexpected PVE path ${path}`);
    },
    async ssh(_node, command) {
      if (command.startsWith('lsblk')) {
        assert.match(command, /--tree/);
        return { stdout: JSON.stringify({ blockdevices: [{ path: '/dev/nvme0n1', type: 'disk', fstype: null, mountpoints: [null] }] }) };
      }
      if (command.includes('readlink -e')) return { stdout: '/dev/nvme0n1' };
      assert.doesNotMatch(command, /nvme disconnect/);
      if (command.includes('nvme ns-rescan')) {
        assert.equal(mappings.some((mapping) => mapping.mapRef === 'group1'), false);
        changes.push(['rescan']);
        return { stdout: 'Namespace removal verified', stderr: '' };
      }
      return { stdout: '/dev/nvme5 /dev/nvme6', stderr: '' };
    },
  };
  return { volume, mappings, changes, services };
}

test('candidate progress counts only mapped eligible volumes and includes blocked results', async () => {
  const { volume, services } = removalFixture();
  const san = services.san;
  services.san = async (path) => path === '/volumes' ? [
    volume,
    { ...volume, name: 'blocked', volumeRef: 'blocked', extendedUniqueIdentifier: '' },
    { ...volume, name: 'unmapped', volumeRef: 'unmapped' },
    { ...volume, name: 'other-plugin', volumeRef: 'other-plugin', metaTags: [{ key: 'plugin', value: 'other' }] },
  ] : path === '/volume-mappings' ? [
    { volumeRef: 'vol1', mapRef: 'group1', id: 'm1' },
    { volumeRef: 'blocked', mapRef: 'group1', id: 'm2' },
    { volumeRef: 'other-plugin', mapRef: 'group1', id: 'm3' },
  ] : san(path);
  const progress = [];
  const result = await inspectCandidates('group1', services, (event) => progress.push(event));
  assert.equal(result.candidates.length, 1);
  assert.equal(result.blocked.length, 1);
  assert.match(result.blocked[0].reason, /no valid namespace EUI/);
  assert.ok(progress.some((event) => event.volume === 'data1' && event.completed === 0));
  assert.ok(progress.some((event) => event.volume === 'blocked' && event.completed === 1));
  assert.deepEqual(progress.at(-1), { total: 2, completed: 2, volume: null, detail: 'Inspection complete' });
});

test('inspection stream handles split UTF-8 chunks and returns the final result', async () => {
  const event = { type: 'progress', data: { total: 1, completed: 0, volume: 'cache-é', detail: 'SSH node1 block-device tree' } };
  const expected = { candidates: [], blocked: [{ label: 'cache-é', reason: 'In use' }] };
  const bytes = new TextEncoder().encode(`${JSON.stringify(event)}\n${JSON.stringify({ type: 'result', data: expected })}`);
  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
      controller.close();
    },
  });
  const progress = [];
  assert.deepEqual(await readInspectionStream(new Response(stream), (update) => progress.push(update)), expected);
  assert.deepEqual(progress, [event.data]);
});

test('failed or truncated inspection streams never return success-shaped results', async () => {
  for (const text of [
    '',
    '{"type":"error","error":"PVE is unreachable"}\n',
    '{"type":"progress","data":{"completed":3,"total":1,"volume":null,"detail":"bad"}}\n',
    '{"type":"result","data":{"candidates":[]}}\n',
  ]) {
    await assert.rejects(readInspectionStream(new Response(text), () => {}));
  }
  await assert.rejects(readInspectionStream(new Response('{"error":"Invalid host"}', { status: 403 }), () => {}), /Invalid host/);
});

test('candidate scans reuse read-only checks within one request and report the active step', async () => {
  let calls = 0;
  const messages = [];
  const source = {
    pve: async () => { calls++; return []; },
    ssh: async () => { calls++; return { stdout: '/dev/nvme0n1' }; },
  };
  const services = candidateInspectionServices(source, (message) => messages.push(message));
  await services.pve('/nodes/node1/disks/lvm');
  await services.pve('/nodes/node1/disks/lvm');
  await services.ssh('node1', 'test -b /dev/example && readlink -e /dev/example');
  await services.ssh('node1', 'test -b /dev/example && readlink -e /dev/example');
  assert.equal(calls, 2);
  assert.ok(messages.includes('Checking PVE GET /nodes/node1/disks/lvm'));
  assert.ok(messages.includes('Finished SSH node1 device path'));
  await candidateInspectionServices(source, () => {}).pve('/nodes/node1/disks/lvm');
  assert.equal(calls, 3);
});

test('a failed candidate inventory is reported with its endpoint and not repeatedly queried', async () => {
  let calls = 0;
  const messages = [];
  const services = candidateInspectionServices({
    pve: async () => { calls++; throw new Error('request timed out'); },
  }, (message) => messages.push(message));
  for (let i = 0; i < 2; i++) {
    await assert.rejects(services.pve('/nodes/node1/disks/lvm'), /PVE GET \/nodes\/node1\/disks\/lvm: request timed out/);
  }
  assert.equal(calls, 1);
  assert.ok(messages.some((message) => message.startsWith('Failed PVE GET')));
});

test('mapping selection uses the volume and selected host group', () => {
  const result = mappingsForVolume([
    { volumeRef: 'vol1', mapRef: 'group1', id: 'm1' },
    { volumeRef: 'vol1', mapRef: 'other', id: 'm2' },
    { volumeRef: 'vol2', mapRef: 'group1', id: 'm3' },
  ], 'vol1', 'group1');
  assert.deepEqual(result, { selected: [{ id: 'm1', target: 'group1' }], other: [{ id: 'm2', target: 'other' }] });
  assert.throws(() => mappingsForVolume([{ volumeRef: 'vol1', mapRef: 'group1' }], 'vol1', 'group1'), /mapping reference/);
});

test('removal unmaps, rescans shared controllers and verifies before clearing metadata', async () => {
  const { services, changes } = removalFixture();
  const result = await removeVolume('vol1', 'group1', false, services);
  assert.deepEqual(changes.map((item) => item[0]), ['/volume-mappings/map1', 'rescan', '/volumes/vol1']);
  assert.deepEqual(changes[2][1], { method: 'POST', body: { metaTags: [] } });
  assert.equal(result.otherMappings.length, 0);
});

test('array deletion is blocked when another host group has a mapping', async () => {
  const { services, changes, mappings } = removalFixture();
  mappings.push({ volumeRef: 'vol1', mapRef: 'group2', id: 'map2' });
  await assert.rejects(removeVolume('vol1', 'group1', true, services), /other mappings/);
  assert.deepEqual(changes, []);
});

test('array deletion only happens after unmapping and checking for remaining mappings', async () => {
  const { services, changes } = removalFixture();
  await removeVolume('vol1', 'group1', true, services);
  assert.deepEqual(changes.map((item) => item[0]), ['/volume-mappings/map1', 'rescan', '/volumes/vol1']);
  assert.equal(changes[2][1].method, 'DELETE');
});

test('metadata-only removal reports and preserves other mappings', async () => {
  const { services, changes, mappings } = removalFixture();
  mappings.push({ volumeRef: 'vol1', mapRef: 'group2', id: 'map2' });
  const result = await removeVolume('vol1', 'group1', false, services);
  assert.deepEqual(result.otherMappings, [{ id: 'map2', target: 'group2' }]);
  assert.deepEqual(mappings.map((mapping) => mapping.id), ['map2']);
  assert.deepEqual(changes.map((item) => item[0]), ['/volume-mappings/map1', 'rescan', '/volumes/vol1']);
});

test('unmapping failures stop before any host rescan or metadata changes', async () => {
  const { services, changes } = removalFixture();
  const san = services.san;
  services.san = async (path, options) => {
    if (path === '/volume-mappings/map1' && options?.method === 'DELETE') throw new Error('array unavailable');
    return san(path, options);
  };
  await assert.rejects(removeVolume('vol1', 'group1', false, services), /Confirmed changes: none.*array unavailable/);
  assert.deepEqual(changes, []);
});

test('a mapping still present after DELETE blocks metadata changes', async () => {
  const { services, changes } = removalFixture();
  const san = services.san;
  services.san = async (path, options) => {
    if (path === '/volume-mappings/map1' && options?.method === 'DELETE') {
      changes.push([path, options]);
      return null;
    }
    return san(path, options);
  };
  await assert.rejects(removeVolume('vol1', 'group1', false, services), /still mapped/);
  assert.deepEqual(changes.map((item) => item[0]), ['/volume-mappings/map1']);
});

test('removal verifies every host before array deletion', async () => {
  const { services, changes } = removalFixture();
  const pve = services.pve;
  const ssh = services.ssh;
  services.pve = async (path) => path === '/nodes'
    ? [{ node: 'node1', status: 'online' }, { node: 'node2', status: 'online' }]
    : pve(path.replace('/node2/', '/node1/'));
  const verified = [];
  services.ssh = async (node, command) => {
    const result = await ssh(node, command);
    if (command.includes('nvme ns-rescan')) verified.push(node);
    return result;
  };
  const san = services.san;
  services.san = async (path, options) => {
    if (path === '/volumes/vol1' && options?.method === 'DELETE') {
      assert.deepEqual(verified, ['node1', 'node2']);
    }
    return san(path, options);
  };
  await removeVolume('vol1', 'group1', true, services);
  assert.deepEqual(changes.map((item) => item[0]), ['/volume-mappings/map1', 'rescan', 'rescan', '/volumes/vol1']);
});

test('failed rescan or disappearance verification stops both array cleanup modes', async () => {
  for (const deleteVolume of [false, true]) {
    for (const failure of ['rescan', 'present', 'unexpected-output']) {
      const { services, changes } = removalFixture();
      const ssh = services.ssh;
      services.ssh = async (node, command) => {
        if (command.includes('nvme ns-rescan')) {
          if (failure === 'rescan') throw new Error('rescan failed');
          if (failure === 'present') throw new Error('Namespace is still present after unmapping and rescan');
          return { stdout: 'unexpected response' };
        }
        return ssh(node, command);
      };
      await assert.rejects(removeVolume('vol1', 'group1', deleteVolume, services),
        /unmapped map1.*(?:rescan failed|still present|Cannot verify namespace removal)/);
      assert.deepEqual(changes.map((item) => item[0]), ['/volume-mappings/map1']);
    }
  }
});

test('invalid controller inventories block removal before unmapping', async () => {
  for (const output of ['', 'nqn.test', '/dev/nvme5 /dev/nvme5', '/dev/nvme5;id']) {
    const { services, changes } = removalFixture();
    const ssh = services.ssh;
    services.ssh = async (node, command) => command.includes('/sys/class/nvme-subsystem/')
      ? { stdout: output } : ssh(node, command);
    await assert.rejects(removeVolume('vol1', 'group1', false, services), /controller/);
    assert.deepEqual(changes, []);
  }
});

test('rescan checks both udev and kernel disappearance without disconnecting controllers', () => {
  const command = rescanCommand('eui.0123456789abcdef', '/dev/nvme5n18', ['/dev/nvme5', '/dev/nvme6']);
  assert.match(command, /nvme ns-rescan \/dev\/nvme5/);
  assert.match(command, /nvme ns-rescan \/dev\/nvme6/);
  assert.match(command, /test ! -L '\/dev\/disk\/by-id\/nvme-eui\.0123456789abcdef'/);
  assert.match(command, /test ! -e '\/sys\/class\/block\/nvme5n18'/);
  assert.doesNotMatch(command, /nvme disconnect/);
  assert.throws(() => rescanCommand('eui.0123456789abcdef', '/dev/sda', ['/dev/nvme5']), /namespace device/);
});

test('subsystem shell inspection accepts multiple namespaces and collects every live RDMA controller', () => {
  const root = mkdtempSync(join(tmpdir(), 'sanmox-subsystem-'));
  try {
    const sub = join(root, 'sys/class/nvme-subsystem/nvme-subsys5');
    const block = join(root, 'sys/class/block');
    const byId = join(root, 'dev/disk/by-id');
    mkdirSync(sub, { recursive: true });
    mkdirSync(block, { recursive: true });
    mkdirSync(byId, { recursive: true });
    writeFileSync(join(sub, 'subsysnqn'), 'nqn.test');
    for (const controller of ['nvme5', 'nvme6']) {
      mkdirSync(join(sub, controller));
      writeFileSync(join(sub, controller, 'transport'), 'rdma');
      writeFileSync(join(sub, controller, 'state'), 'live');
    }
    for (const name of ['nvme5n17', 'nvme5n18']) {
      mkdirSync(join(sub, name));
      symlinkSync(join(sub, name), join(block, name));
      writeFileSync(join(root, 'dev', name), '');
    }
    symlinkSync(join(root, 'dev/nvme5n18'), join(byId, 'nvme-eui.0123456789abcdef'));
    const command = subsystemCommand('eui.0123456789abcdef')
      .replaceAll('/sys/', `${root}/sys/`)
      .replaceAll('/dev/', `${root}/dev/`)
      .replace('test -b "$device"', 'test -f "$device"');
    const result = execFileSync('sh', ['-c', command], { encoding: 'utf8' });
    assert.deepEqual(result.trim().split(/\s+/), [join(root, 'dev/nvme5'), join(root, 'dev/nvme6')]);
    writeFileSync(join(sub, 'nvme6/state'), 'connecting');
    assert.throws(() => execFileSync('sh', ['-c', command], { stdio: 'pipe' }), /not live/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('rescan shell verification rejects stale udev links and remaining kernel devices', () => {
  const root = mkdtempSync(join(tmpdir(), 'sanmox-rescan-'));
  try {
    const byId = join(root, 'dev/disk/by-id/nvme-eui.0123456789abcdef');
    const block = join(root, 'sys/class/block/nvme5n18');
    mkdirSync(join(root, 'dev/disk/by-id'), { recursive: true });
    mkdirSync(join(root, 'sys/class/block'), { recursive: true });
    const command = rescanCommand('eui.0123456789abcdef', '/dev/nvme5n18', ['/dev/nvme5'])
      .replaceAll('/sys/', `${root}/sys/`)
      .replaceAll('/dev/', `${root}/dev/`);
    const script = `nvme() { test "$1" = ns-rescan; }
udevadm() { :; }
sleep() { :; }
${command}`;
    writeFileSync(block, '');
    assert.throws(() => execFileSync('sh', ['-c', script], { stdio: 'pipe' }), /still present/);
    rmSync(block);
    symlinkSync(join(root, 'missing-device'), byId);
    assert.throws(() => execFileSync('sh', ['-c', script], { stdio: 'pipe' }), /still present/);
    rmSync(byId);
    assert.equal(execFileSync('sh', ['-c', script], { encoding: 'utf8' }).trim(), 'Namespace removal verified');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('in-use or unreachable nodes block all removal actions', async () => {
  for (const reason of ['used', 'offline', 'subsystem']) {
    const { services, changes } = removalFixture();
    const pve = services.pve;
    const ssh = services.ssh;
    services.pve = async (path) => {
      if (reason === 'offline' && path === '/nodes') return [{ node: 'node1', status: 'offline' }];
      if (reason === 'used' && path.endsWith('/disks/list')) return [{ wwn: 'eui.0123456789abcdef', used: 'LVM' }];
      return pve(path);
    };
    services.ssh = async (node, command) => {
      if (reason === 'subsystem' && command.includes('/sys/class/nvme-subsystem/')) throw new Error('Cannot identify exactly one NVMe subsystem');
      return ssh(node, command);
    };
    await assert.rejects(removeVolume('vol1', 'group1', false, services));
    assert.deepEqual(changes, []);
  }
});

test('a remaining PV alias blocks removal', async () => {
  const { volume, services } = removalFixture();
  const pve = services.pve;
  services.pve = async (path) => path.endsWith('/disks/lvm')
    ? { children: [{ name: 'still-used', children: [{ name: '/dev/disk/by-id/nvme-eui.0123456789abcdef' }] }] }
    : pve(path);
  await assert.rejects(inspectVolume(volume, 'group1', services), /belongs to VG still-used/);
});

test('namespace inspection uses the by-id device when PVE omits its EUI or disk entry', async () => {
  for (const disks of [[], [{ devpath: '/dev/nvme0n1', wwn: 'unknown' }]]) {
    const { volume, services } = removalFixture();
    const pve = services.pve;
    services.pve = async (path) => path.endsWith('/disks/list') ? disks : pve(path);
    assert.equal((await inspectVolume(volume, 'group1', services)).namespace, 'eui.0123456789abcdef');
  }
});

test('an in-use PVE device path blocks removal even without a matching EUI', async () => {
  const { services, changes } = removalFixture();
  const pve = services.pve;
  services.pve = async (path) => path.endsWith('/disks/list')
    ? [{ devpath: '/dev/nvme0n1', wwn: 'unknown', used: 'LVM' }]
    : pve(path);
  await assert.rejects(removeVolume('vol1', 'group1', false, services), /in use: LVM/);
  assert.deepEqual(changes, []);
});

test('missing namespaces and mismatched block-device identities stop removal', async () => {
  for (const failure of ['missing', 'wrong-device', 'wrong-tree']) {
    const { services, changes } = removalFixture();
    const ssh = services.ssh;
    services.ssh = async (node, command) => {
      if (command.includes('readlink -e')) {
        assert.match(command, /test -b/);
        if (failure === 'missing') throw new Error('Namespace is not present');
        if (failure === 'wrong-device') return { stdout: '/dev/sda' };
      }
      if (failure === 'wrong-tree' && command.startsWith('lsblk')) {
        return { stdout: JSON.stringify({ blockdevices: [{ path: '/dev/nvme1n1', type: 'disk', fstype: null, mountpoints: [null] }] }) };
      }
      return ssh(node, command);
    };
    await assert.rejects(removeVolume('vol1', 'group1', false, services),
      failure === 'missing' ? /not present/ : failure === 'wrong-device' ? /Cannot resolve namespace/ : /identity is inconsistent/);
    assert.deepEqual(changes, []);
  }
});

test('an omitted PVE disk entry does not bypass block-device or subsystem checks', async () => {
  for (const failure of ['lvm', 'subsystem']) {
    const { services, changes } = removalFixture();
    const pve = services.pve;
    const ssh = services.ssh;
    services.pve = async (path) => path.endsWith('/disks/list') ? [] : pve(path);
    services.ssh = async (node, command) => {
      if (failure === 'lvm' && command.startsWith('lsblk')) {
        return { stdout: JSON.stringify({ blockdevices: [{ path: '/dev/nvme0n1', type: 'disk', fstype: 'LVM2_member', mountpoints: [null] }] }) };
      }
      if (failure === 'subsystem' && command.includes('/sys/class/nvme-subsystem/')) throw new Error('Cannot identify exactly one NVMe subsystem');
      return ssh(node, command);
    };
    await assert.rejects(removeVolume('vol1', 'group1', false, services),
      failure === 'lvm' ? /filesystem, partition/ : /exactly one NVMe subsystem/);
    assert.deepEqual(changes, []);
  }
});

test('a guest snapshot referencing a missing storage blocks removal', async () => {
  const { volume, services } = removalFixture();
  const pve = services.pve;
  services.pve = async (path) => {
    if (path === '/nodes/node1/qemu') return [{ vmid: 100 }];
    if (path === '/nodes/node1/qemu/100/snapshot') return [{ name: 'before' }, { name: 'current' }];
    if (path === '/nodes/node1/qemu/100/config') return {};
    if (path === '/nodes/node1/qemu/100/snapshot/before/config') return { scsi0: 'old-storage:vm-100-disk-0' };
    return pve(path);
  };
  await assert.rejects(inspectVolume(volume, 'group1', services), /snapshot before references missing storage old-storage/);
});

test('a missing volume is reported without making changes', async () => {
  const { services, changes } = removalFixture();
  services.san = async (path) => {
    assert.equal(path, '/volumes');
    return [];
  };
  assert.equal((await removeVolume('vol1', 'group1', false, services)).alreadyRemoved, true);
  assert.deepEqual(changes, []);
});

test('subsystem inspection rejects invalid namespace input', () => {
  assert.throws(() => subsystemCommand('eui.0123456789abcdef;id'), /Invalid/);
});
test('a successful empty HTTPS response does not require JSON', async (t) => {
  t.mock.method(https, 'request', (_url, _options, callback) => {
    const request = new EventEmitter();
    request.end = () => {
      const response = new EventEmitter();
      response.statusCode = 204;
      callback(response);
      response.emit('end');
    };
    return request;
  });
  assert.equal(await requestJson('https://array.example', '/test'), null);
});

test('HTTPS errors and malformed JSON are not treated as success', async (t) => {
  let status = 400;
  t.mock.method(https, 'request', (_url, _options, callback) => {
    const request = new EventEmitter();
    request.end = () => {
      const response = new EventEmitter();
      response.statusCode = status;
      callback(response);
      response.emit('data', Buffer.from('not json'));
      response.emit('end');
    };
    return request;
  });
  await assert.rejects(requestJson('https://array.example', '/test'), /400/);
  status = 200;
  await assert.rejects(requestJson('https://array.example', '/test'), /invalid JSON/);
});

test('network errors identify the upstream and path without URL credentials or query values', async (t) => {
  t.mock.method(https, 'request', (_url, _options, _callback) => {
    const request = new EventEmitter();
    request.end = () => request.emit('error', new Error('connection timed out'));
    return request;
  });
  await assert.rejects(
    requestJson('https://user:secret@array.example', '/storage-pools?token=secret', { service: 'SANtricity' }),
    (error) => {
      assert.match(error.message, /SANtricity GET https:\/\/array\.example\/storage-pools: connection timed out/);
      assert.doesNotMatch(error.message, /secret|token/);
      return true;
    },
  );
});
