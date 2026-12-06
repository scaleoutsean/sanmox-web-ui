export async function call(url, body) {
  const response = await fetch(url, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || `Request failed (${response.status})`);
  return result.data;
}

export async function readInspectionStream(response, onProgress) {
  if (!response.ok) {
    const result = await response.json();
    throw new Error(result.error || `Inspection failed (${response.status})`);
  }
  if (!response.body) throw new Error('Inspection response has no stream');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '';
  let result;
  function readLine(line) {
    if (!line.trim()) return;
    const event = JSON.parse(line);
    if (event.type === 'error') throw new Error(event.error || 'Inspection failed');
    if (result !== undefined) throw new Error('Unexpected event after inspection result');
    if (event.type === 'progress') {
      const progress = event.data;
      if (!progress || !Number.isSafeInteger(progress.completed) || progress.completed < 0 ||
          (progress.total !== null && (!Number.isSafeInteger(progress.total) || progress.total < progress.completed)) ||
          typeof progress.detail !== 'string' || (progress.volume !== null && typeof progress.volume !== 'string')) {
        throw new Error('Invalid inspection progress');
      }
      onProgress(progress);
    } else if (event.type === 'result') {
      if (!event.data || !Array.isArray(event.data.candidates) || !Array.isArray(event.data.blocked)) {
        throw new Error('Invalid inspection result');
      }
      result = event.data;
    } else {
      throw new Error('Unknown inspection event');
    }
  }
  try {
    while (true) {
      const { value, done } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) readLine(line);
      if (done) break;
    }
    readLine(pending);
    if (result === undefined) throw new Error('Inspection connection ended before a result was received. Run the read-only inspection again.');
    return result;
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}

export async function inspectMappedVolumes(group, onProgress) {
  const response = await fetch('/api/removal/candidates/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ group }),
  });
  return readInspectionStream(response, onProgress);
}
