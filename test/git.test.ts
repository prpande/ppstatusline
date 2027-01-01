import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectGitState } from '../src/git.ts';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, windowsHide: true });
}

function remove(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
}

function repoWithOneCommit(): string {
  // A hook's GIT_DIR or GIT_INDEX_FILE would point the fixture at a real repository.
  for (const key of Object.keys(process.env)) if (key.toUpperCase().startsWith('GIT_')) delete process.env[key];
  const dir = mkdtempSync(join(tmpdir(), 'ppstatusline-git-'));
  // A path that is never created, so the developer's git settings cannot change the result.
  process.env.HOME = process.env.XDG_CONFIG_HOME = join(dir, 'no-home');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  git(dir, 'init', '--quiet');
  git(dir, 'config', 'core.fsmonitor', 'false');
  writeFileSync(join(dir, 'tracked.txt'), 'content');
  git(dir, 'add', 'tracked.txt');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'one');
  return dir;
}

test('reading git state leaves the index unwritten', async () => {
  const dir = repoWithOneCommit();
  const index = join(dir, '.git', 'index');
  const stale = new Date('2001-01-01T00:00:00Z');
  utimesSync(join(dir, 'tracked.txt'), stale, stale);
  const before = readFileSync(index);

  const state = await collectGitState(dir);

  assert.equal(state?.dirty, false);
  assert.deepEqual(readFileSync(index), before);

  git(dir, 'status', '--porcelain');
  assert.notDeepEqual(readFileSync(index), before, 'a plain status must rewrite this index');

  writeFileSync(join(dir, 'untracked.txt'), 'new');
  assert.equal((await collectGitState(dir))?.dirty, true);
});

// The setting `status` was started with, read from git's own trace.
async function watcherSettingOfStatus(dir: string): Promise<string | undefined> {
  const trace = join(dir, '.git', 'trace');
  process.env.GIT_TRACE2_EVENT = trace;
  try {
    assert.notEqual(await collectGitState(dir), null);
  } finally {
    delete process.env.GIT_TRACE2_EVENT;
  }
  const argv = readFileSync(trace, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { event: string; argv?: string[] })
    .find((e) => e.event === 'start' && e.argv?.includes('status'))?.argv;
  return argv?.find((arg) => arg.startsWith('core.fsmonitor='));
}

test('a core.fsmonitor command is not run', async (t) => {
  const dir = repoWithOneCommit();
  t.after(() => remove(dir));
  const marker = join(dir, '.git', 'watcher-ran');
  const hook = join(dir, '.git', 'watcher.sh');
  writeFileSync(hook, `#!/bin/sh\necho x > "${marker.replaceAll('\\', '/')}"\n`, { mode: 0o755 });
  git(dir, 'config', 'core.fsmonitor', hook.replaceAll('\\', '/'));

  const setting = await watcherSettingOfStatus(dir);

  assert.equal(existsSync(marker), false);
  assert.equal(setting, 'core.fsmonitor=false');
});

// No watcher starts here because HOME is missing, so only what `status` was asked for is checked.
test('the built-in file watcher stays on', async (t) => {
  const dir = repoWithOneCommit();
  t.after(() => remove(dir));
  git(dir, 'config', 'core.fsmonitor', 'true');

  assert.equal(await watcherSettingOfStatus(dir), 'core.fsmonitor=true');
});

test('a status too large to read does not show as clean', async (t) => {
  const dir = repoWithOneCommit();
  t.after(() => remove(dir));
  for (let i = 0; i < 5500; i++) writeFileSync(join(dir, `${'u'.repeat(195)}${i}`), '');

  const state = await collectGitState(dir);

  assert.equal(state?.dirty, true);
});
