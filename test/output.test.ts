import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cachePathFor } from '../src/cache.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const UNPRINTABLE = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\u061c\u200e\u200f]/;
// The colour and link codes the status line writes itself.
const OWN_CODES = /\x1b\[[\d;]*m|\x1b\]8;;[^\x00-\x1f]*\x1b\\/g;

test('control characters from outside never reach stdout', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ppstatusline-out-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  const dist = join(dir, 'dist');
  const tsc = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
  execFileSync(process.execPath, [tsc, '-p', join(ROOT, 'tsconfig.json'), '--outDir', dist, '--sourceMap', 'false']);
  writeFileSync(join(dist, 'package.json'), '{"type":"module"}');

  const home = join(dir, 'home');
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
  for (const key of Object.keys(env)) {
    if (key === 'NO_COLOR' || (/^GIT_/i.test(key) && key !== 'GIT_CONFIG_NOSYSTEM')) delete env[key as keyof typeof env];
  }
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env });
  const branch = 'to\u202epic\u009b\u061c';
  const originUrl = 'https://example.invalid/own\x1b[2Jer/na\x07me';
  git('init', '--quiet');
  git('symbolic-ref', 'HEAD', `refs/heads/${branch}`);
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', 'one');
  git('remote', 'add', 'origin', originUrl);

  const cache = join(home, '.claude', 'statusline-cache', basename(cachePathFor(originUrl, branch)));
  mkdirSync(join(cache, '..'), { recursive: true });
  const render = (url: string): string => {
    const value = { number: '4\x1b[2J2', url, state: 'OPEN_PASSING' };
    writeFileSync(cache, JSON.stringify({ value, fetchedAt: Date.now() }));
    const payload = {
      model: { display_name: 'Op\x07u\u200es' },
      session_name: 'na\x1b]0;title\x07me\u2066',
      workspace: { current_dir: repo, git_worktree: 'work\r\u200ftree' },
    };
    return execFileSync(process.execPath, [join(dist, 'index.js')], { env, input: JSON.stringify(payload), encoding: 'utf8' });
  };

  for (const url of ['https://example.invalid/pull/\x1b\\42', 'file:///made-up']) {
    const out = render(url);
    const visible = out.replace(OWN_CODES, '').split('\n');
    for (const line of visible) assert.doesNotMatch(line, UNPRINTABLE);
    for (const text of ['Opus', 'na]0;titleme', 'worktree', 'topic', 'own[2Jer/name', '#4[2J2']) {
      assert.ok(visible.join(' ').includes(text), `${text} in ${JSON.stringify(out)}`);
    }
    const link = url.startsWith('https://') ? 'https://example.invalid/pull/\\42' : '';
    // The label's colour code follows the opening link code, not the closing one.
    assert.ok(out.includes(`\x1b]8;;${link}\x1b\\\x1b[32m`), JSON.stringify(out));
  }
});
