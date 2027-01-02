import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

// A stand-in named gh on PATH that runs the script `pr` from the folder it is started in.
function standInGh(t: TestContext): { dir: string; answer: (script: string) => void } {
  const dir = mkdtempSync(join(tmpdir(), 'ppstatusline-gh-'));
  const { PATH } = process.env;
  t.after(() => {
    Object.assign(process.env, { PATH });
    rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  });
  process.env.HOME = process.env.USERPROFILE = process.env.GH_CONFIG_DIR = join(dir, 'no-home');
  if (process.platform === 'win32') copyFileSync(process.execPath, join(dir, 'gh.exe'));
  else writeFileSync(join(dir, 'gh'), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o755 });
  writeFileSync(join(dir, 'package.json'), '{"type":"commonjs"}');
  process.env.PATH = dir;
  return { dir, answer: (script) => writeFileSync(join(dir, 'pr'), script) };
}

const OPEN_PR = { number: 7, url: 'https://example.invalid/pull/7', state: 'OPEN_PASSING' } as const;

test('a failed gh call is told apart from no PR', async (t) => {
  const { dir, answer } = standInGh(t);
  answer('console.log("[]")');
  assert.equal(await fetchPrInfo(dir, 'main'), null);
  answer('process.exit(1)');
  assert.equal(await fetchPrInfo(dir, 'main'), undefined);
  for (const output of ['not json', '{}', '[null]']) {
    answer(`console.log(${JSON.stringify(output)})`);
    assert.equal(await fetchPrInfo(dir, 'main'), undefined, output);
  }
  process.env.PATH = '';
  assert.equal(await fetchPrInfo(dir, 'main'), undefined);
});

test('a failed gh call keeps the cached PR', async (t) => {
  const { dir, answer } = standInGh(t);
  const { writeCacheAtomic } = await import('../src/cache.ts');
  const path = join(dir, 'cache.json');
  const read = () => JSON.parse(readFileSync(path, 'utf8'));
  answer('process.exit(1)');

  writeCacheAtomic(path, { value: await fetchPrInfo(dir, 'main'), fetchedAt: 1 });
  assert.deepEqual(read(), { value: null, fetchedAt: 1 });

  writeCacheAtomic(path, { value: OPEN_PR, fetchedAt: 2 });
  writeCacheAtomic(path, { value: await fetchPrInfo(dir, 'main'), fetchedAt: 3 });
  assert.deepEqual(read(), { value: OPEN_PR, fetchedAt: 3 });

  answer('console.log("[]")');
  writeCacheAtomic(path, { value: await fetchPrInfo(dir, 'main'), fetchedAt: 4 });
  assert.deepEqual(read(), { value: null, fetchedAt: 4 });
});

test('gh is started with transports and lazy fetch off', async (t) => {
  const { dir, answer } = standInGh(t);
  answer(`require('node:fs').writeFileSync('env', process.env.GIT_ALLOW_PROTOCOL + ' ' + process.env.GIT_NO_LAZY_FETCH); console.log('[]')`);

  await fetchPrInfo(dir, 'main');

  assert.equal(readFileSync(join(dir, 'env'), 'utf8'), `${'x'.repeat(256)} 1`);
});
