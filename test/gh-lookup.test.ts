import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A developer's shell may already set this, which would hide what the module does itself.
delete process.env.NoDefaultCurrentDirectoryInExePath;
for (const key of Object.keys(process.env)) if (/^(GIT|GH|GITHUB)_/i.test(key)) delete process.env[key];
// Its own file, as the background refresh loads this module without git.ts.
const { fetchPrInfo } = await import('../src/gh.ts');

test('gh is not taken from the viewed folder', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ppstatusline-lookup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  process.env.HOME = process.env.XDG_CONFIG_HOME = process.env.GH_CONFIG_DIR = join(dir, 'no-home');
  const marker = join(dir, 'ran');
  // A copy of node named gh runs the script named by gh's first argument.
  copyFileSync(process.execPath, join(dir, 'gh.exe'));
  writeFileSync(join(dir, 'pr'), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x');`);

  await fetchPrInfo(dir, 'main');

  assert.equal(existsSync(marker), false);
});
