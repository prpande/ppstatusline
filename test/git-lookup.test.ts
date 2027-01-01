import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A developer's shell may already set this, which would hide what the module does itself.
delete process.env.NoDefaultCurrentDirectoryInExePath;
for (const key of Object.keys(process.env)) if (key.toUpperCase().startsWith('GIT_')) delete process.env[key];
// Its own file, so that no other module under test is loaded beside it.
const { collectGitState } = await import('../src/git.ts');

test('git is not taken from the viewed folder', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ppstatusline-lookup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  process.env.HOME = process.env.XDG_CONFIG_HOME = join(dir, 'no-home');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, windowsHide: true });
  git('init', '--quiet');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'one');
  copyFileSync(process.execPath, join(dir, 'git.exe'));

  // A copy of node rejects git's arguments, so a state is read only when the real git ran.
  assert.notEqual(await collectGitState(dir), null);
});
