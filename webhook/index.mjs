// GitHub App webhooks -> profile workflow dispatch. Cloudflare Worker / Web Crypto.
// The only outbound call is to the configured profile repository's workflow.
// Never log, persist or forward webhook payloads, private repository names or code.
const utf8 = new TextEncoder();
const MAX_BYTES = 5 * 1024 * 1024; // Larger deliveries are covered by scheduled refresh.
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const response = (status, body) => new Response(body, {
  status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
});

async function readBody(request) {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) { await reader.cancel(); return null; }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return body;
}

export async function validSignature(body, signature, secret) {
  if (!secret || !/^sha256=[a-fA-F0-9]{64}$/.test(signature ?? '')) return false;
  const expected = Uint8Array.from(signature.slice(7).match(/../g), hex => parseInt(hex, 16));
  const key = await crypto.subtle.importKey('raw', utf8.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  return crypto.subtle.verify('HMAC', key, expected, body);
}

// Webhook headers and JSON are trusted only after signature validation.
const lifecycle = new Set(['created', 'deleted', 'renamed', 'edited', 'archived', 'unarchived',
  'publicized', 'privatized', 'transferred']);

export function shouldRefresh(event, payload, env) {
  if (!payload || typeof payload !== 'object') return false;
  const owner = env.PROFILE_OWNER;
  const action = payload.action;
  if (event === 'installation_repositories' || event === 'installation') {
    return same(payload.installation?.account?.login, owner) &&
      (event === 'installation_repositories' ? ['added', 'removed'].includes(action) : action === 'created');
  }
  const repo = payload.repository;
  if (!repo || !same(repo.owner?.login, owner)) {
    // Outgoing transfer can change the owner in the payload.
    return event === 'repository' && action === 'transferred' &&
      same(payload.changes?.owner?.from?.login ?? payload.changes?.owner?.from?.user?.login, owner);
  }
  // A public-to-private transition must refresh so the old public entry disappears.
  if (event === 'repository' && lifecycle.has(action)) {
    return repo.private === false || action === 'privatized' || action === 'transferred';
  }
  if (repo.private !== false) return false;
  if (event === 'public') return true;
  // Skip ALL profile-repo pushes, including updater bot commits, to prevent loops.
  // The existing native workflow already handles profile source/README changes.
  if (event === 'push') return !same(repo.name, env.PROFILE_REPO);
  if (event === 'star') return ['created', 'deleted'].includes(action);
  if (event === 'fork') return true;
  return false;
}

export async function handleWebhook(request, env, dispatchFetch = fetch) {
  const path = new URL(request.url).pathname;
  if (request.method === 'GET' && path === '/') return response(200, 'Profile refresh relay');
  if (path !== '/github-webhook') return response(404, 'Not found');
  if (request.method !== 'POST') return response(405, 'Method not allowed');
  if (!env.GITHUB_WEBHOOK_SECRET || !env.GITHUB_DISPATCH_TOKEN ||
      !/^[a-zA-Z0-9-]+$/.test(env.PROFILE_OWNER ?? '') ||
      !/^[a-zA-Z0-9_.-]+$/.test(env.PROFILE_REPO ?? '') ||
      !env.PROFILE_BRANCH) return response(503, 'Relay is not configured');

  const signature = request.headers.get('x-hub-signature-256');
  if (!/^sha256=[a-fA-F0-9]{64}$/.test(signature ?? '')) return response(401, 'Unauthorized');
  const declared = Number(request.headers.get('content-length'));
  if (declared > MAX_BYTES) return response(413, 'Payload too large');
  const body = await readBody(request);
  if (!body) return response(413, 'Payload too large');
  if (!(await validSignature(body, signature, env.GITHUB_WEBHOOK_SECRET))) return response(401, 'Unauthorized');

  let payload;
  try { payload = JSON.parse(new TextDecoder().decode(body)); }
  catch { return response(400, 'Invalid JSON'); }
  const event = request.headers.get('x-github-event');
  if (event === 'ping') return response(200, 'Webhook verified');
  if (!shouldRefresh(event, payload, env)) return response(200, 'Ignored');

  // workflow_dispatch needs Actions: write only on the profile repo.
  // repository_dispatch is still supported in the profile workflow for other integrations.
  const endpoint = 'https://api.github.com/repos/' +
    encodeURIComponent(env.PROFILE_OWNER) + '/' + encodeURIComponent(env.PROFILE_REPO) +
    '/actions/workflows/update-profile-stats.yml/dispatches';
  try {
    const result = await dispatchFetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: 'Bearer ' + env.GITHUB_DISPATCH_TOKEN,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'rishabh-profile-refresh-relay',
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ref: env.PROFILE_BRANCH, inputs: { source: 'webhook' } }),
      signal: AbortSignal.timeout(7000),
    });
    // Old API versions return 204; newer successful dispatches may return 200.
    if (result.status === 204 || result.status === 200) return response(202, 'Refresh requested');
    // Do not leak auth information or response bodies.
    return response(502, 'GitHub dispatch rejected');
  } catch { return response(502, 'GitHub dispatch unavailable'); }
}

export default { fetch: (request, env) => handleWebhook(request, env) };
