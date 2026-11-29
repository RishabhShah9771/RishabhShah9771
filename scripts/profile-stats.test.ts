import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collectPublic, summarize, renderOverview, renderReadme, replaceSection, publish,
} from './generate_profile_stats.ts';
import type { Repo } from './generate_profile_stats.ts';

const owner = 'example-user', date = '2026-11-28';
const repo = (name: string, options: Partial<Repo> = {}): Repo => ({
  name, private: false, fork: false, archived: false, language: 'TypeScript',
  pushed_at: '2026-11-25T00:00:00Z', created_at: '2026-01-01T00:00:00Z',
  stargazers_count: 2, forks_count: 1, description: null,
  html_url: 'https://github.com/' + owner + '/' + name,
  owner: { login: owner }, ...options,
});
const account = { public_repos: 4, followers: 3 };

test('collects every public repository across multiple pages and excludes private data', async () => {
  const first = Array.from({ length: 100 }, (_, i) => repo('repo-' + i));
  const paths: string[] = [];
  const result = await collectPublic(owner, async path => {
    paths.push(path);
    if (!path.includes('/repos?')) return { public_repos: 101, followers: 2 };
    return path.endsWith('page=1') ? first : [repo('final-repo'), repo('hidden', { private: true })];
  });
  assert.equal(paths.length, 3);
  assert.equal(result.repos.length, 101);
  assert.ok(result.repos.some(r => r.name === 'final-repo'));
  assert.ok(!result.repos.some(r => r.name === 'hidden'));
});

test('rejects incomplete inventories rather than publishing inaccurate zeroes', async () => {
  await assert.rejects(collectPublic(owner, async path => path.includes('/repos?') ? [repo('one')] : account), /inventory changed/);
});

test('repository summary excludes forks, archived, self and private projects without losing public counts', () => {
  const s = summarize(owner, account, [
    repo(owner), repo('new'), repo('fork', { fork: true }),
    repo('archived', { archived: true }), repo('private-secret', { private: true }),
  ], date);
  assert.equal(s.publicRepos, 4);
  assert.equal(s.originalProjects, 1);
  assert.equal(s.recentProjects, 1);
  assert.equal(s.stars, 8);
  assert.equal(s.forks, 4);
  assert.deepEqual(s.languages, [['TypeScript', 1]]);
  assert.equal(s.recent[0].name, 'new');
  assert.ok(!renderOverview('light', s).includes('private-secret'));
});

test('escapes untrusted language text and keeps generated links safe', () => {
  const s = summarize(owner, account, [repo('project_1', { language: '<script>& | JavaScript' })], date);
  const svg = renderOverview('dark', s);
  assert.ok(svg.includes('&lt;script&gt;&amp;'));
  assert.ok(!svg.includes('<script>'));
  const readme = '<!-- PROFILE_SUMMARY:START -->\nold\n<!-- PROFILE_SUMMARY:END -->\n<!-- PROFILE_FEATURED:START -->\nold\n<!-- PROFILE_FEATURED:END -->';
  const result = renderReadme(readme, owner, s);
  assert.ok(!result.includes('project_1'));
  assert.ok(!result.includes('PROFILE_RECENT'));
  assert.ok(!result.includes('<script>'));
  assert.equal(renderReadme(result, owner, s), result);
  assert.throws(() => replaceSection('bad', 'PROFILE_SUMMARY', ''), /markers/);
});

test('publishes a fixed set of files and leaves unchanged files untouched', async () => {
  const root = await mkdtemp(join(tmpdir(), 'github-profile-test-'));
  try {
    const readme = '<!-- PROFILE_SUMMARY:START -->\nold\n<!-- PROFILE_SUMMARY:END -->\n<!-- PROFILE_FEATURED:START -->\nold\n<!-- PROFILE_FEATURED:END -->';
    await writeFile(join(root, 'README.md'), readme);
    const s = summarize(owner, account, [repo('project')], date);
    await publish(root, owner, s);
    const statBefore = await stat(join(root, 'assets', 'generated', 'github-stats-dark.svg'));
    await publish(root, owner, s);
    assert.equal((await stat(join(root, 'assets', 'generated', 'github-stats-dark.svg'))).mtimeMs, statBefore.mtimeMs);
    assert.ok((await readFile(join(root, 'README.md'), 'utf8')).includes('Automatically refreshed from the GitHub API.'));
    assert.ok((await readFile(join(root, 'assets', 'generated', 'about-light.svg'), 'utf8')).startsWith('<svg'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('cleans up only stale files in the explicitly generator-owned directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'github-profile-cleanup-'));
  try {
    const generated = join(root, 'assets', 'generated');
    const staticDir = join(root, 'assets', 'static');
    await mkdir(generated, { recursive: true });
    await mkdir(staticDir, { recursive: true });
    await writeFile(join(generated, 'obsolete-snapshot.svg'), 'obsolete');
    await writeFile(join(generated, 'portfolio.svg'), 'obsolete contact badge');
    await writeFile(join(generated, 'github-activity-dark.svg'), 'obsolete chart');
    await writeFile(join(generated, 'github-activity-light.svg'), 'obsolete chart');
    await writeFile(join(staticDir, 'original-artwork.png'), 'preserve');
    await writeFile(join(root, 'unrelated.txt'), 'preserve');
    const readme = '<!-- PROFILE_SUMMARY:START -->\nold\n<!-- PROFILE_SUMMARY:END -->\n<!-- PROFILE_FEATURED:START -->\nold\n<!-- PROFILE_FEATURED:END -->';
    await writeFile(join(root, 'README.md'), readme);
    await publish(root, owner, summarize(owner, account, [repo('LittleLemon')], date));
    await assert.rejects(readFile(join(generated, 'obsolete-snapshot.svg')), { code: 'ENOENT' });
    assert.equal(await readFile(join(staticDir, 'original-artwork.png'), 'utf8'), 'preserve');
    assert.equal(await readFile(join(root, 'unrelated.txt'), 'utf8'), 'preserve');
    await assert.rejects(readFile(join(generated, 'portfolio.svg')), { code: 'ENOENT' });
    await assert.rejects(readFile(join(generated, 'github-activity-dark.svg')), { code: 'ENOENT' });
    await assert.rejects(readFile(join(generated, 'github-activity-light.svg')), { code: 'ENOENT' });
    assert.ok((await readFile(join(generated, 'project-little-lemon-light.svg'), 'utf8')).includes('Little Lemon'));
    assert.ok((await readFile(join(generated, 'linkedin.svg'), 'utf8')).includes('LinkedIn'));
    assert.ok((await readFile(join(generated, 'about-dark.svg'), 'utf8')).includes('Ontario, Canada'));
    assert.ok((await readFile(join(generated, 'project-little-lemon-dark.svg'), 'utf8')).includes('Little Lemon'));
    assert.ok((await readFile(join(generated, 'recent-light.svg'), 'utf8')).includes('LittleLemon'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('new public repositories and deletions change summaries; deleted featured cards are removed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'profile-inventory-change-'));
  try {
    const readme = '<!-- PROFILE_FEATURED:START -->\nold\n<!-- PROFILE_FEATURED:END -->\n<!-- PROFILE_SUMMARY:START -->\nold\n<!-- PROFILE_SUMMARY:END -->\n<!-- PROFILE_RECENT:START -->\nduplicate links\n<!-- PROFILE_RECENT:END -->';
    await writeFile(join(root, 'README.md'), readme);
    const first = summarize(owner, { public_repos: 1, followers: 0 }, [repo('LittleLemon')], date);
    await publish(root, owner, first);
    const initial = await readFile(join(root, 'README.md'), 'utf8');
    assert.ok(initial.includes('/LittleLemon'));
    assert.ok(!initial.includes('duplicate links'));
    const next = summarize(owner, { public_repos: 2, followers: 1 }, [repo('new-project'), repo('other-project')], date);
    await publish(root, owner, next);
    assert.equal(next.publicRepos, 2);
    assert.equal(next.followers, 1);
    assert.ok(!(await readFile(join(root, 'README.md'), 'utf8')).includes('/LittleLemon'));
    await assert.rejects(readFile(join(root, 'assets', 'generated', 'project-little-lemon-light.svg')), { code: 'ENOENT' });
    assert.ok((await readFile(join(root, 'assets', 'generated', 'recent-dark.svg'), 'utf8')).includes('new-project'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('retries a changing inventory before publishing a consistent snapshot', async () => {
  let attempts = 0;
  const result = await collectPublic(owner, async path => {
    if (!path.includes('/repos?')) {
      attempts++;
      return { public_repos: 2, followers: 1 };
    }
    return attempts === 1 ? [repo('first')] : [repo('first'), repo('newly-created')];
  });
  assert.equal(attempts, 2);
  assert.equal(result.repos.length, 2);
});
