import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchPrInfo } from '../src/gh.ts';

test('gh is not taken from the viewed folder', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ppstatusline-gh-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  // No token and an empty config folder, so the real gh stops before it reaches the network.
  for (const key of Object.keys(process.env)) if (/^(GIT|GH|GITHUB)_/i.test(key)) delete process.env[key];
  process.env.HOME = process.env.XDG_CONFIG_HOME = process.env.GH_CONFIG_DIR = join(dir, 'no-home');
  delete process.env.NoDefaultCurrentDirectoryInExePath;
  const marker = join(dir, 'ran');
  // A copy of node named gh runs the script named by gh's first argument.
  copyFileSync(process.execPath, join(dir, 'gh.exe'));
  writeFileSync(join(dir, 'package.json'), '{"type":"commonjs"}');
  writeFileSync(join(dir, 'pr'), `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x');`);
  execFileSync(join(dir, 'gh.exe'), ['pr'], { cwd: dir, windowsHide: true });
  assert.equal(existsSync(marker), true, 'the stand-in must write its marker when run');
  rmSync(marker);

  await fetchPrInfo(dir, 'main');

  assert.equal(existsSync(marker), false);
});
