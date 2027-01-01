import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectGitState } from '../src/git.ts';

function repoWithOneCommit(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ppstatusline-git-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, windowsHide: true });
  git('init', '--quiet');
  writeFileSync(join(dir, 'tracked.txt'), 'content');
  git('add', 'tracked.txt');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'one');
  return dir;
}

test('reading git state leaves the index unwritten', async () => {
  delete process.env.GIT_OPTIONAL_LOCKS;
  const dir = repoWithOneCommit();
  const stale = new Date('2001-01-01T00:00:00Z');
  utimesSync(join(dir, 'tracked.txt'), stale, stale);
  const before = readFileSync(join(dir, '.git', 'index'));

  const state = await collectGitState(dir);

  assert.equal(state?.dirty, false);
  assert.deepEqual(readFileSync(join(dir, '.git', 'index')), before);
});
