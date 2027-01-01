import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectGitState } from '../src/git.ts';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, windowsHide: true });
}

function repoWithOneCommit(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ppstatusline-git-'));
  // A path that is never created, so the developer's git settings cannot change the result.
  process.env.GIT_CONFIG_GLOBAL = join(dir, 'no-global-config');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  git(dir, 'init', '--quiet');
  git(dir, 'config', 'core.fsmonitor', 'false');
  git(dir, 'config', 'core.excludesFile', join(dir, 'no-global-ignore'));
  git(dir, 'config', 'status.showUntrackedFiles', 'normal');
  writeFileSync(join(dir, 'tracked.txt'), 'content');
  git(dir, 'add', 'tracked.txt');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'one');
  return dir;
}

test('reading git state leaves the index unwritten', async () => {
  // A hook's GIT_DIR or GIT_INDEX_FILE would point the fixture at a real repository.
  for (const key of Object.keys(process.env)) if (key.toUpperCase().startsWith('GIT_')) delete process.env[key];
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
