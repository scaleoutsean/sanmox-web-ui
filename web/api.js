import https from 'node:https';
import net from 'node:net';

export function requestJson(baseUrl, path, { method = 'GET', headers = {}, body, insecure = false, service = 'Upstream' } = {}) {
  const url = new URL(path, baseUrl);
  if (url.protocol !== 'https:' || url.origin !== new URL(baseUrl).origin) {
    throw new Error('Only same-origin HTTPS API requests are supported');
  }
  const context = `${service} ${method} ${url.origin}${url.pathname}`;
  const data = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = https.request(url, {
      method,
      headers: {
        Accept: 'application/json',
        ...headers,
        ...(data === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }),
      },
      rejectUnauthorized: !insecure,
      timeout: 30000,
    }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('error', (error) => reject(new Error(`${context}: ${error.message}`)));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (response.statusCode < 200 || response.statusCode >= 300) {
          reject(new Error(`${context}: request failed (${response.statusCode}): ${text.slice(0, 1000)}`));
          return;
        }
        if (!text.trim()) {
          resolve(null);
          return;
        }
        try {
          resolve(JSON.parse(text));
        } catch {
          reject(new Error(`${context}: invalid JSON response`));
        }
      });
    });
    request.on('timeout', () => request.destroy(new Error('request timed out after 30 seconds')));
    request.on('error', (error) => reject(new Error(`${context}: ${error.message}`)));
    if (data !== undefined) request.write(data);
    request.end();
  });
}

export function required(value, label, pattern) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error(`Invalid ${label}`);
  return value;
}

export function arraySerial(value) {
  if (typeof value !== 'string') throw new Error('Invalid SANtricity chassis serial number');
  return required(value.trim(), 'SANtricity chassis serial number', /^[A-Za-z0-9_-]{1,64}$/);
}

export function eui(value) {
  const result = required(value, 'namespace EUI', /^eui\.(?:[0-9a-f]{16}|[0-9a-f]{32})$/i).toLowerCase();
  if (/^eui\.0+$/.test(result)) throw new Error('Invalid namespace EUI');
  return result;
}

export function volumeEui(value) {
  if (typeof value !== 'string' || !/^(?:[0-9a-f]{16}|[0-9a-f]{32})$/i.test(value) || /^0+$/.test(value)) {
    return null;
  }
  return `eui.${value.toLowerCase()}`;
}

export function discoveryPortals(value) {
  if (typeof value !== 'string') throw new Error('Enter one or two comma-separated discovery portals');
  const portals = value.split(',').map((portal) => portal.trim());
  const hostname = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
  if (portals.length > 2 || portals.some((portal) =>
    portal === '0.0.0.0' || (net.isIP(portal) !== 4 &&
      (!hostname.test(portal) || /^[\d.]+$/.test(portal))))) {
    throw new Error('Enter one or two valid IPv4 addresses or FQDN discovery portals');
  }
  return [...new Set(portals)];
}

export function connectCommand(portal) {
  if (discoveryPortals(portal).length !== 1 || portal.includes(',')) throw new Error('Enter one valid discovery portal');
  const rescan = `for c in /sys/class/nvme/nvme[0-9]*; do
    test -f "$c/transport" && test -f "$c/address" || continue
    test "$(cat "$c/transport")" = rdma || continue
    case ",$(cat "$c/address")," in
      *",traddr=$address,"*) nvme ns-rescan "/dev/\${c##*/}" || exit 1 ;;
    esac
  done`;
  return `set -e; address=$(getent ahostsv4 '${portal}' | awk 'NR == 1 {print $1}'); test -n "$address" || { echo 'Portal did not resolve to IPv4' >&2; exit 1; }; nvme connect-all -t rdma -a "$address" -p; ${rescan}; udevadm settle`;
}

export async function connectNodes(nodes, portals, namespace, ssh) {
  const device = `/dev/disk/by-id/nvme-${eui(namespace)}`;
  const results = [];
  for (const node of nodes) {
    const portalResults = [];
    try {
      const { stdout } = await ssh(node, `if test -b ${device}; then echo present; else echo absent; fi`);
      if (stdout === 'present') {
        const verification = await ssh(node, `nvme list-subsys "$(readlink -f ${device})"`);
        results.push({ node, alreadyConnected: true, portals: [], verification: { ok: true, paths: verification.stdout, warning: verification.stderr } });
        continue;
      }
      if (stdout !== 'absent') throw new Error('Unexpected namespace check response');
    } catch (error) {
      results.push({ node, portals: [], verification: { ok: false, error: error.message } });
      continue;
    }
    for (const portal of portals) {
      try {
        const { stdout, stderr } = await ssh(node, connectCommand(portal));
        portalResults.push({ portal, ok: true, output: stdout, warning: stderr });
      } catch (error) {
        portalResults.push({ portal, ok: false, error: error.message });
      }
    }
    let verification;
    try {
      const { stdout, stderr } = await ssh(node, `test -b ${device} && nvme list-subsys "$(readlink -f ${device})"`);
      verification = { ok: true, paths: stdout, warning: stderr };
    } catch (error) {
      verification = { ok: false, error: error.message };
    }
    results.push({ node, portals: portalResults, verification });
  }
  return results;
}

export function volumeName(value) {
  return required(value, 'volume name (1-32 alphanumeric characters)', /^[A-Za-z0-9]{1,32}$/);
}

export function volumeSize(value, maximum) {
  const size = Number(value);
  if (!Number.isSafeInteger(maximum) || maximum <= 0) throw new Error('Invalid MAX_VOLUME_SIZE_GIB configuration');
  if ((typeof value !== 'number' && typeof value !== 'string') ||
      (typeof value === 'string' && !value.trim()) ||
      !Number.isSafeInteger(size) || size <= 0 || size > maximum) {
    throw new Error(`Size must be a whole number between 1 and ${maximum} GiB`);
  }
  return size;
}

export function volumeNames(name) {
  volumeName(name);
  return { storage: `${name}-lvm`, vg: `${name}-vg` };
}

export function endpointOrigin(value) {
  if (!value) return null;
  const url = new URL(value);
  if (url.protocol !== 'https:') throw new Error('Configured API endpoints must use HTTPS');
  return url.origin;
}

export async function connectionStatus({ san, pve }) {
  const [array, cluster] = await Promise.allSettled([
    (async () => {
      const info = await san('');
      if (!info || typeof info.name !== 'string') throw new Error('Invalid SANtricity system response');
      return { ok: true, name: info.name, serial: arraySerial(info.chassisSerialNumber), status: info.status };
    })(),
    (async () => {
      const [status, nodes] = await Promise.all([pve('/cluster/status'), pve('/nodes')]);
      if (!Array.isArray(status) || !Array.isArray(nodes) || !nodes.length) throw new Error('Invalid PVE cluster response');
      const info = status.find((item) => item.type === 'cluster');
      if (info && typeof info.name !== 'string') throw new Error('PVE cluster has no name');
      return { ok: true, name: info ? info.name : 'Standalone PVE', nodes: nodes.length, online: nodes.filter((item) => item.status === 'online').length };
    })(),
  ]);
  return {
    santricity: array.status === 'fulfilled' ? array.value : { ok: false, error: array.reason.message },
    pve: cluster.status === 'fulfilled' ? cluster.value : { ok: false, error: cluster.reason.message },
  };
}
