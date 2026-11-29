import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { handleWebhook, shouldRefresh } from './index.mjs';

const env = { PROFILE_OWNER: 'RishabhShah9771', PROFILE_REPO: 'RishabhShah9771', PROFILE_BRANCH: 'main',
  GITHUB_WEBHOOK_SECRET: 'test-only-secret-not-a-real-credential', GITHUB_DISPATCH_TOKEN: 'test-token' };
const repository = { name: 'NewProject', private: false, owner: { login: env.PROFILE_OWNER } };
const payload = { repository };

function signed(event, json = payload, secret = env.GITHUB_WEBHOOK_SECRET) {
  const body = JSON.stringify(json);
  return new Request('https://relay.example/github-webhook', {
    method: 'POST', headers: {
      'x-github-event': event,
      'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex'),
    }, body,
  });
}
const never = () => assert.fail('Unexpected dispatch');

test('rejects unsigned, incorrectly signed and tampered payloads', async () => {
  for (const request of [
    new Request('https://relay.example/github-webhook', { method: 'POST', body: '{}' }),
    signed('push', payload, 'wrong-secret'),
    new Request('https://relay.example/github-webhook', { method: 'POST', headers: signed('push').headers, body: '{}' }),
  ]) assert.equal((await handleWebhook(request, env, never)).status, 401);
});

test('signed ping is acknowledged without running a workflow', async () => {
  assert.equal((await handleWebhook(signed('ping', {}), env, never)).status, 200);
});

test('push requests only the profile workflow via scoped workflow_dispatch', async () => {
  let calls = 0;
  const result = await handleWebhook(signed('push'), env, async (url, init) => {
    calls++;
    assert.equal(url, 'https://api.github.com/repos/RishabhShah9771/RishabhShah9771/actions/workflows/update-profile-stats.yml/dispatches');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.Authorization, 'Bearer test-token');
    assert.equal(init.redirect, 'error');
    assert.deepEqual(JSON.parse(init.body), { ref: 'main', inputs: { source: 'webhook' } });
    assert.ok(!init.body.includes('NewProject'));
    return new Response(null, { status: 204 });
  });
  assert.equal(result.status, 202);
  assert.equal(calls, 1);
});

test('public repo lifecycle, stars, forks and installation changes request refresh', () => {
  for (const action of ['created', 'deleted', 'renamed', 'edited', 'archived', 'unarchived', 'publicized', 'transferred']) {
    assert.equal(shouldRefresh('repository', { ...payload, action }, env), true, action);
  }
  for (const action of ['created', 'deleted']) {
    assert.equal(shouldRefresh('star', { ...payload, action }, env), true);
  }
  assert.equal(shouldRefresh('fork', payload, env), true);
  assert.equal(shouldRefresh('public', payload, env), true);
  assert.equal(shouldRefresh('installation_repositories', {
    action: 'added', installation: { account: { login: env.PROFILE_OWNER } },
  }, env), true);
  assert.equal(shouldRefresh('installation_repositories', {
    action: 'removed', installation: { account: { login: env.PROFILE_OWNER } },
  }, env), true);
});

test('public to private still triggers removal; ordinary private activity is ignored', async () => {
  const privateRepo = { repository: { ...repository, private: true } };
  assert.equal(shouldRefresh('repository', { ...privateRepo, action: 'privatized' }, env), true);
  assert.equal(shouldRefresh('repository', { ...privateRepo, action: 'created' }, env), false);
  for (const event of ['push', 'star', 'fork']) {
    const result = await handleWebhook(signed(event, { ...privateRepo, action: 'created' }), env, never);
    assert.equal(result.status, 200);
    assert.equal(await result.text(), 'Ignored');
  }
});

test('unrelated owners and profile pushes are ignored; recursive dispatch is impossible', async () => {
  for (const request of [
    signed('push', { repository: { ...repository, owner: { login: 'someone-else' } } }),
    signed('push', { repository: { ...repository, name: env.PROFILE_REPO } }),
    signed('workflow_dispatch'),
    signed('repository_dispatch'),
    signed('workflow_run'),
  ]) {
    const result = await handleWebhook(request, env, never);
    assert.equal(await result.text(), 'Ignored');
  }
});

test('unconfigured Worker fails closed', async () => {
  assert.equal((await handleWebhook(signed('push'), { ...env, GITHUB_DISPATCH_TOKEN: '' }, never)).status, 503);
});

test('accepts new API success status and reports dispatch failure without secrets', async () => {
  assert.equal((await handleWebhook(signed('push'), env, async () => new Response('{}', { status: 200 }))).status, 202);
  const rejected = await handleWebhook(signed('push'), env, async () => new Response('secret data', { status: 403 }));
  assert.equal(rejected.status, 502);
  assert.equal(await rejected.text(), 'GitHub dispatch rejected');
  assert.equal((await handleWebhook(signed('push'), env, async () => { throw Error('private data'); })).status, 502);
});

test('malformed JSON and oversized payloads are safely rejected', async () => {
  const body = '{invalid';
  const bad = new Request('https://relay.example/github-webhook', {
    method: 'POST', headers: { 'x-github-event': 'push',
      'x-hub-signature-256': 'sha256=' + createHmac('sha256', env.GITHUB_WEBHOOK_SECRET).update(body).digest('hex') }, body,
  });
  assert.equal((await handleWebhook(bad, env, never)).status, 400);
  const large = signed('push', { data: 'x'.repeat(5 * 1024 * 1024) });
  assert.equal((await handleWebhook(large, env, never)).status, 413);
});
