import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { findProgram } from '../src/programs.ts';

test('a program is found only through a full path on PATH', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ppstatusline-path-'));
  const { PATH } = process.env;
  const cwd = process.cwd();
  t.after(() => {
    process.chdir(cwd);
    Object.assign(process.env, { PATH });
    rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  });
  const file = join(dir, process.platform === 'win32' ? 'tool.exe' : 'tool');
  writeFileSync(file, '', { mode: 0o755 });
  process.chdir(dir);

  process.env.PATH = ['.', '', '..'].join(delimiter);
  assert.equal(findProgram('tool'), null);

  process.env.PATH = ['.', `"${dir}"`].join(delimiter);
  assert.equal(findProgram('tool'), file);
});
