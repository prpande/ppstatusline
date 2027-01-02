import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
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
  process.env.HOME = process.env.USERPROFILE = process.env.XDG_CONFIG_HOME = join(dir, 'no-home');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  git(dir, 'init', '--quiet');
  git(dir, 'config', 'core.fsmonitor', 'false');
  writeFileSync(join(dir, 'tracked.txt'), 'content');
  git(dir, 'add', 'tracked.txt');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'one');
  return dir;
}

test('reading git state leaves the index unwritten', async (t) => {
  const dir = repoWithOneCommit();
  t.after(() => remove(dir));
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
  writeFileSync(join(dir, '.git', 'watcher.sh'), '#!/bin/sh\necho x > .git/watcher-ran\n', { mode: 0o755 });
  // Relative, so a space in the temp path cannot stop the shell from running it.
  git(dir, 'config', 'core.fsmonitor', '.git/watcher.sh');
  git(dir, '--no-optional-locks', 'status', '--porcelain');
  assert.equal(existsSync(marker), true, 'a plain status must run this command');
  rmSync(marker);

  const setting = await watcherSettingOfStatus(dir);

  assert.equal(existsSync(marker), false);
  assert.equal(setting, 'core.fsmonitor=');
});

// No watcher starts in these because HOME is missing, so only what `status` was asked for is checked.
for (const [values, expected] of [
  [['true'], 'core.fsmonitor=true'],
  [['yes'], 'core.fsmonitor=true'],
  [['false'], 'core.fsmonitor='],
  [['.git/watcher.sh', 'true'], 'core.fsmonitor=true'],
] as const) {
  test(`core.fsmonitor set to ${values.join(' then ')} gives status ${expected}`, async (t) => {
    const dir = repoWithOneCommit();
    t.after(() => remove(dir));
    git(dir, 'config', '--unset-all', 'core.fsmonitor');
    for (const value of values) git(dir, 'config', '--add', 'core.fsmonitor', value);

    assert.equal(await watcherSettingOfStatus(dir), expected);
  });
}

test('a status too large to read does not show as clean', async (t) => {
  const dir = repoWithOneCommit();
  t.after(() => remove(dir));
  for (let i = 0; i < 5500; i++) writeFileSync(join(dir, `${'u'.repeat(195)}${i}`), '');

  const state = await collectGitState(dir);

  assert.equal(state?.dirty, true);
});

test('a status that fails does not show as clean', async (t) => {
  const dir = repoWithOneCommit();
  t.after(() => remove(dir));
  writeFileSync(join(dir, '.git', 'index'), 'not an index');

  assert.equal((await collectGitState(dir))?.dirty, true);
});

test('git is not taken from the viewed folder', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = repoWithOneCommit();
  const { PATH, NoDefaultCurrentDirectoryInExePath } = process.env;
  t.after(() => {
    Object.assign(process.env, { PATH });
    if (NoDefaultCurrentDirectoryInExePath !== undefined) Object.assign(process.env, { NoDefaultCurrentDirectoryInExePath });
    remove(dir);
  });
  copyFileSync(process.execPath, join(dir, 'git.exe'));
  delete process.env.NoDefaultCurrentDirectoryInExePath;

  // A copy of node rejects git's arguments, so a state is read only when the real git ran.
  assert.notEqual(await collectGitState(dir), null);

  process.env.PATH = `.${delimiter}${PATH}`;
  assert.notEqual(await collectGitState(dir), null);
});

const IDENTITY = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];

function commitAll(dir: string): void {
  git(dir, 'add', '-A');
  git(dir, ...IDENTITY, 'commit', '--quiet', '-m', 'next');
}

// Forward slashes, so the path survives the shell that git starts a configured command in.
function slashed(path: string): string {
  return path.replaceAll('\\', '/');
}

function fixture(t: TestContext): { dir: string; marker: (name: string) => string; command: (name: string) => string } {
  const dir = repoWithOneCommit();
  t.after(() => remove(dir));
  const marker = (name: string): string => join(dir, '.git', name);
  return { dir, marker, command: (name) => `echo x >> '${slashed(marker(name))}'; cat` };
}

function changeStat(path: string): void {
  const stale = new Date('2001-01-01T00:00:00Z');
  utimesSync(path, stale, stale);
}

function useFilter(dir: string, name: string): void {
  writeFileSync(join(dir, '.gitattributes'), `*.txt filter=${name}\n`);
  commitAll(dir);
  changeStat(join(dir, 'tracked.txt'));
}

function globalConfig(dir: string, ...pairs: [string, string][]): void {
  mkdirSync(join(dir, '.git', 'home'), { recursive: true });
  process.env.HOME = process.env.USERPROFILE = join(dir, '.git', 'home');
  for (const [key, value] of pairs) git(dir, 'config', '--global', key, value);
}

for (const kind of ['clean', 'process']) {
  test(`a ${kind} filter from the repository is not run`, async (t) => {
    const { dir, marker, command } = fixture(t);
    useFilter(dir, 'Made.Up');
    git(dir, 'config', `filter.Made.Up.${kind}`, command('ran'));

    const state = await collectGitState(dir);

    assert.equal(existsSync(marker('ran')), false);
    assert.equal(state?.dirty, true);
  });
}

function addSubmodule(parent: string, source: string, name: string): string {
  git(parent, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', slashed(source), name);
  commitAll(parent);
  return join(parent, name);
}

function submoduleWithFilter(t: TestContext) {
  const inner = fixture(t);
  useFilter(inner.dir, 'f');
  const middle = fixture(t);
  addSubmodule(middle.dir, inner.dir, 'inner');
  const outer = fixture(t);
  const mid = addSubmodule(outer.dir, middle.dir, 'mid');
  git(mid, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'update', '--init');
  const deepest = join(mid, 'inner');
  git(deepest, 'config', 'filter.f.clean', outer.command('ran'));
  changeStat(join(deepest, 'tracked.txt'));
  return outer;
}

test('a filter from a nested submodule is not run', async (t) => {
  const { dir, marker } = submoduleWithFilter(t);
  const below = join(dir, 'below');
  mkdirSync(below);

  const state = await collectGitState(below);

  assert.equal(existsSync(marker('ran')), false);
  assert.equal(state?.dirty, true);
});

test('git variables from the caller do not change which filters are read', async (t) => {
  const { dir, marker } = submoduleWithFilter(t);
  t.after(() => {
    delete process.env.GIT_DIR;
    delete process.env.GIT_WORK_TREE;
    delete process.env.GIT_CONFIG;
  });
  process.env.GIT_DIR = join(dir, '.git');
  process.env.GIT_WORK_TREE = dir;
  process.env.GIT_CONFIG = join(dir, 'no-config');

  await collectGitState(dir);

  assert.equal(existsSync(marker('ran')), false);
});

test('a filter from the user settings is still run', async (t) => {
  const { dir, marker, command } = fixture(t);
  useFilter(dir, 'f');
  globalConfig(dir, ['filter.f.clean', command('user-ran')], ['filter.f.required', 'true']);

  const state = await collectGitState(dir);

  assert.equal(existsSync(marker('user-ran')), true);
  assert.equal(state?.dirty, false);
});

test('the user clean filter runs when the repository names the same filter', async (t) => {
  const { dir, marker, command } = fixture(t);
  useFilter(dir, 'f');
  globalConfig(dir, ['filter.f.clean', command('user-ran')]);
  git(dir, 'config', 'filter.f.clean', command('repo-ran'));

  const state = await collectGitState(dir);

  assert.equal(existsSync(marker('repo-ran')), false);
  assert.equal(existsSync(marker('user-ran')), true);
  assert.equal(state?.dirty, false);
});

test('the user process filter runs when the repository names the same filter', async (t) => {
  const { dir, marker, command } = fixture(t);
  useFilter(dir, 'f');
  globalConfig(dir, ['filter.f.process', command('user-ran')]);
  git(dir, 'config', 'filter.f.process', command('repo-ran'));

  await collectGitState(dir);

  assert.equal(existsSync(marker('repo-ran')), false);
  assert.equal(existsSync(marker('user-ran')), true);
});

// git ignores a clean command once a process setting exists, even an empty one.
test('a repository process filter over a user clean filter does not read as clean', async (t) => {
  const { dir, marker, command } = fixture(t);
  writeFileSync(join(dir, '.gitattributes'), '*.txt filter=f\n');
  commitAll(dir);
  globalConfig(dir, ['filter.f.clean', 'tr a-z A-Z']);
  git(dir, 'config', 'filter.f.process', command('repo-ran'));
  changeStat(join(dir, 'tracked.txt'));

  const state = await collectGitState(dir);

  assert.equal(existsSync(marker('repo-ran')), false);
  assert.equal(state?.dirty, true);
});

test('a filter name that cannot be overridden leaves status unrun', async (t) => {
  const { dir, marker, command } = fixture(t);
  useFilter(dir, 'a=b');
  git(dir, 'config', 'filter.a=b.clean', command('ran'));

  const state = await collectGitState(dir);

  assert.equal(existsSync(marker('ran')), false);
  assert.equal(state?.dirty, true);
});

// A byte that is not UTF-8 cannot be written through `git config`, so the file is appended to as bytes.
function appendFilter(config: string, name: Buffer, command: Buffer): void {
  const parts = ['[filter "', name, '"]\n\tclean = "', command, '"\n'];
  appendFileSync(config, Buffer.concat(parts.map((part) => Buffer.from(part))));
}

const NOT_UTF8 = Buffer.from([0xff]);

test('a repository filter whose name is not UTF-8 is not run', async (t) => {
  const { dir, marker, command } = fixture(t);
  const attributes = Buffer.concat([Buffer.from('*.txt filter='), NOT_UTF8, Buffer.from('\n')]);
  writeFileSync(join(dir, '.git', 'info', 'attributes'), attributes);
  appendFilter(join(dir, '.git', 'config'), NOT_UTF8, Buffer.from(command('ran')));
  changeStat(join(dir, 'tracked.txt'));
  git(dir, '--no-optional-locks', 'status', '--porcelain');
  assert.equal(existsSync(marker('ran')), true, 'a plain status must run this command');
  rmSync(marker('ran'));

  const state = await collectGitState(dir);

  assert.equal(existsSync(marker('ran')), false);
  assert.equal(state?.dirty, true);
});

test('a user filter command that is not UTF-8 leaves status unrun', async (t) => {
  const { dir, marker, command } = fixture(t);
  useFilter(dir, 'f');
  globalConfig(dir);
  const value = Buffer.concat([Buffer.from(`${command('user-ran')} '`), NOT_UTF8, Buffer.from("'")]);
  appendFilter(join(dir, '.git', 'home', '.gitconfig'), Buffer.from('f'), value);
  git(dir, 'config', 'filter.f.clean', command('repo-ran'));

  const state = await collectGitState(dir);

  assert.equal(existsSync(marker('user-ran')), false);
  assert.equal(existsSync(marker('repo-ran')), false);
  assert.equal(state?.dirty, true);
});

test('a repository filter whose name holds wildcard characters is not run', async (t) => {
  const { dir, marker, command } = fixture(t);
  useFilter(dir, 'a*?[x]');
  git(dir, 'config', 'filter.a*?[x].clean', command('ran'));
  // A file that the override argument would match if it were expanded as a wildcard.
  writeFileSync(join(dir, 'filter.a1x.clean='), '');
  git(dir, '--no-optional-locks', 'status', '--porcelain');
  assert.equal(existsSync(marker('ran')), true, 'a plain status must run this command');
  rmSync(marker('ran'));
  changeStat(join(dir, 'tracked.txt'));

  const state = await collectGitState(dir);

  assert.equal(existsSync(marker('ran')), false);
  assert.equal(state?.dirty, true);
});

test('submodules nested past 20 levels do not show as clean', async (t) => {
  const { dir } = fixture(t);
  const levels = [dir];
  for (let i = 1; i <= 21; i++) {
    const level = join(levels[i - 1]!, 'm');
    mkdirSync(level);
    git(level, 'init', '--quiet');
    levels.push(level);
  }
  for (let i = 21; i >= 1; i--) {
    writeFileSync(join(levels[i]!, 'file'), 'x');
    commitAll(levels[i]!);
  }
  commitAll(dir);
  git(dir, 'status', '--porcelain');

  assert.equal((await collectGitState(levels[1]!))?.dirty, false);
  assert.equal((await collectGitState(dir))?.dirty, true);
});

type Transport = (dir: string, marker: string) => void;

const TRANSPORTS: Record<string, Transport> = {
  uploadpack: (dir, marker) => {
    git(dir, 'config', 'remote.origin.url', slashed(dir));
    git(dir, 'config', 'remote.origin.uploadpack', `echo x >> '${marker}'; false`);
  },
  'core.sshCommand': (dir, marker) => {
    git(dir, 'config', 'remote.origin.url', 'ssh://example.invalid/r');
    git(dir, 'config', 'core.sshCommand', `echo x >> '${marker}'; false`);
  },
  'core.gitProxy': (dir, marker) => {
    const proxy = join(dir, '.git', 'proxy.sh');
    writeFileSync(proxy, `#!/bin/sh\necho x >> '${marker}'\nexit 1\n`, { mode: 0o755 });
    git(dir, 'config', 'remote.origin.url', 'git://example.invalid/r');
    git(dir, 'config', 'core.gitProxy', slashed(proxy));
  },
  'an ext:: remote': (dir, marker) => {
    git(dir, 'config', 'protocol.ext.allow', 'always');
    git(dir, 'config', 'remote.origin.url', `ext::sh -c echo% x% >>% '${marker}';% false`);
  },
  'a none:: remote': (dir, marker) => {
    helperOnPath(dir, 'git-remote-none', marker);
    git(dir, 'config', 'remote.origin.url', 'none::x');
  },
  'a remote with an empty helper name': (dir, marker) => {
    helperOnPath(dir, 'git-remote-', marker);
    git(dir, 'config', 'remote.origin.url', '::x');
  },
};

function helperOnPath(dir: string, name: string, marker: string): void {
  const bin = join(dir, '.git', 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, name), `#!/bin/sh\necho x >> '${marker}'\nexit 1\n`, { mode: 0o755 });
  process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
}

for (const [name, setUp] of Object.entries(TRANSPORTS)) {
  test(`a missing object is not fetched through ${name}`, async (t) => {
    const { dir, marker } = fixture(t);
    const { PATH } = process.env;
    t.after(() => Object.assign(process.env, { PATH }));
    const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: dir, encoding: 'utf8' }).trim();
    writeFileSync(join(dir, 'staged.txt'), 'new');
    git(dir, 'add', 'staged.txt');
    git(dir, 'config', 'core.repositoryformatversion', '1');
    git(dir, 'config', 'extensions.partialClone', 'origin');
    git(dir, 'config', 'remote.origin.promisor', 'true');
    setUp(dir, slashed(marker('ran')));
    rmSync(join(dir, '.git', 'objects', tree.slice(0, 2), tree.slice(2)), { force: true });
    assert.throws(() => execFileSync('git', ['--no-optional-locks', 'status'], { cwd: dir, stdio: 'ignore' }));
    assert.equal(existsSync(marker('ran')), true, 'a plain status must run this command');
    rmSync(marker('ran'));

    await collectGitState(dir);

    assert.equal(existsSync(marker('ran')), false);
  });
}

test('every git call turns off transports, lazy fetch and implicit bare repositories', async (t) => {
  const { dir, marker } = fixture(t);
  t.after(() => {
    delete process.env.GIT_TRACE2_EVENT;
    delete process.env.GIT_TRACE2_ENV_VARS;
  });
  process.env.GIT_TRACE2_EVENT = marker('trace');
  process.env.GIT_TRACE2_ENV_VARS = 'GIT_ALLOW_PROTOCOL,GIT_NO_LAZY_FETCH';

  await collectGitState(dir);

  const events = readFileSync(marker('trace'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { event: string; sid: string; argv?: string[]; param?: string; value?: string });
  const calls = events.filter((e) => e.event === 'start' && !e.sid.includes('/'));
  assert.ok(calls.length > 1);
  for (const call of calls) {
    assert.deepEqual(call.argv?.slice(1, 4), ['--no-optional-locks', '-c', 'safe.bareRepository=explicit']);
    const env = events.filter((e) => e.event === 'def_param' && e.sid === call.sid).map((e) => `${e.param}=${e.value}`);
    assert.ok(env.includes(`GIT_ALLOW_PROTOCOL=${'x'.repeat(256)}`), call.argv?.join(' '));
    assert.ok(env.includes('GIT_NO_LAZY_FETCH=1'), call.argv?.join(' '));
  }
});

test('a bare repository layout committed in a subfolder is not used', async (t) => {
  const { dir, marker, command } = fixture(t);
  const inner = join(dir, 'inner');
  git(dir, '-c', 'protocol.file.allow=always', 'clone', '--quiet', '--bare', '--no-hardlinks', dir, inner);
  for (const folder of ['refs', 'wt']) {
    mkdirSync(join(inner, folder), { recursive: true });
    writeFileSync(join(inner, folder, 'keep'), '');
  }
  writeFileSync(join(inner, 'config'), '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = wt\n');
  appendFileSync(join(inner, 'config'), `\tfsmonitor = "${command('ran')}"\n`);
  commitAll(dir);
  const clone = join(dir, '.git', 'clone');
  git(dir, '-c', 'protocol.file.allow=always', 'clone', '--quiet', dir, clone);

  assert.equal(await collectGitState(join(clone, 'inner', 'wt')), null);
  assert.equal(await collectGitState(join(clone, 'inner')), null);
  assert.equal(existsSync(marker('ran')), false);
});

test('a change under a long path shows the marker', { skip: process.platform !== 'win32' }, async (t) => {
  const { dir } = fixture(t);
  const deep = join(dir, 'd'.repeat(120), 'e'.repeat(120));
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, 'untracked.txt'), 'new');

  assert.equal((await collectGitState(dir))?.dirty, true);
});

function withSubmodule(t: TestContext) {
  const inner = fixture(t);
  const outer = fixture(t);
  return { ...outer, sub: addSubmodule(outer.dir, inner.dir, 'sub') };
}

async function dirtyOf(dir: string): Promise<boolean | undefined> {
  return (await collectGitState(dir))?.dirty;
}

test('a change inside a submodule shows the marker and the submodule filter is not run', async (t) => {
  const { dir, sub, marker, command } = withSubmodule(t);
  assert.equal(await dirtyOf(dir), false);
  const attributes = execFileSync('git', ['rev-parse', '--git-path', 'info/attributes'], { cwd: sub, encoding: 'utf8' }).trim();
  writeFileSync(resolve(sub, attributes), '*.txt filter=f\n');
  git(sub, 'config', 'filter.f.clean', command('ran'));
  // The same size as before, so git has to read the content to see the change.
  writeFileSync(join(sub, 'tracked.txt'), 'CONTENT');
  changeStat(join(sub, 'tracked.txt'));

  assert.equal(await dirtyOf(dir), true);
  assert.equal(existsSync(marker('ran')), false);
});

test('a moved or staged submodule commit shows the marker', async (t) => {
  const { dir, sub } = withSubmodule(t);
  git(sub, ...IDENTITY, 'commit', '--quiet', '--allow-empty', '-m', 'two');
  assert.equal(await dirtyOf(dir), true);

  git(dir, 'add', 'sub');
  assert.equal(await dirtyOf(dir), true);
});

test('a submodule whose folder is deleted shows the marker', async (t) => {
  const { dir, sub } = withSubmodule(t);
  remove(sub);

  assert.equal(await dirtyOf(dir), true);
});

test('a staged removal of the last gitlink shows the marker', async (t) => {
  const { dir, sub } = withSubmodule(t);
  git(dir, 'rm', '--quiet', '-f', '.gitmodules');
  commitAll(dir);
  assert.equal(await dirtyOf(dir), false);
  git(dir, 'update-index', '--force-remove', 'sub');
  remove(sub);

  assert.equal(await dirtyOf(dir), true);
});

test('a change inside a submodule shows the marker when the caller asks for literal pathspecs', async (t) => {
  const { dir, sub } = withSubmodule(t);
  t.after(() => {
    delete process.env.GIT_LITERAL_PATHSPECS;
  });
  writeFileSync(join(sub, 'untracked.txt'), 'new');
  process.env.GIT_LITERAL_PATHSPECS = '1';

  assert.equal(await dirtyOf(dir), true);
});

type Call = { event: string; sid: string; argv?: string[] };

async function tracedState(dir: string, trace: string) {
  process.env.GIT_TRACE2_EVENT = trace;
  let dirty: boolean | undefined;
  try {
    dirty = await dirtyOf(dir);
  } finally {
    delete process.env.GIT_TRACE2_EVENT;
  }
  const events = readFileSync(trace, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Call);
  // A `/` in the id marks a git started by another git.
  const starts = events.filter((e) => e.event === 'start' && !e.sid.includes('/'));
  return { dirty, events, statuses: starts.filter((e) => e.argv?.includes('status')), starts };
}

test('a work tree without a gitlink runs one status, which enters no submodule', async (t) => {
  const { dir, marker } = fixture(t);

  const { dirty, statuses } = await tracedState(dir, marker('trace'));

  assert.equal(dirty, false);
  assert.equal(statuses.length, 1);
  assert.ok(statuses[0]!.argv!.includes('--ignore-submodules=all'));
});

test('the second status starts only after every listing, without a submodule filter', async (t) => {
  const { dir, sub, marker, command } = withSubmodule(t);
  git(sub, 'config', 'filter.f.clean', command('ran'));

  const { events, statuses, starts } = await tracedState(dir, marker('trace'));

  assert.equal(statuses.length, 2);
  assert.ok(!statuses[1]!.argv!.includes('--ignore-submodules=all'));
  assert.ok(statuses[1]!.argv!.includes('filter.f.clean='));
  const listings = starts.filter((e) => e.argv?.includes('ls-files'));
  assert.equal(listings.length, 2);
  const secondStart = events.indexOf(events.find((e) => e.event === 'start' && e.sid === statuses[1]!.sid)!);
  for (const listing of listings) {
    const end = events.findIndex((e) => e.event === 'exit' && e.sid === listing.sid);
    assert.ok(end >= 0 && end < secondStart);
  }
  assert.equal(existsSync(marker('ran')), false);
});

// A gitlink name holding U+FFFD is refused by the listing, while `status` reads it.
for (const [name, untracked] of [
  ['an empty', false],
  ['a non-empty', true],
] as const) {
  test(`a failed listing with ${name} first status shows the marker and runs no second status`, async (t) => {
    const { dir, marker } = fixture(t);
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    git(dir, 'update-index', '--add', '--cacheinfo', `160000,${head},bad\ufffd`);
    git(dir, ...IDENTITY, 'commit', '--quiet', '-m', 'gitlink');
    mkdirSync(join(dir, 'bad\ufffd'));
    if (untracked) writeFileSync(join(dir, 'untracked.txt'), 'new');
    const first = execFileSync('git', ['status', '--porcelain', '--ignore-submodules=all'], { cwd: dir, encoding: 'utf8' });
    assert.equal(first !== '', untracked);

    const { dirty, statuses } = await tracedState(dir, marker('trace'));

    assert.equal(dirty, true);
    assert.equal(statuses.length, 1);
  });
}

test('at most 8 submodule reads run at a time', async (t) => {
  const { dir, marker } = fixture(t);
  const source = fixture(t);
  const count = 40;
  for (let i = 0; i < count; i++) cpSync(source.dir, join(dir, `sub${i}`), { recursive: true });
  commitAll(dir);

  const { dirty, events, starts } = await tracedState(dir, marker('trace'));

  assert.equal(dirty, false);
  const reads = new Set(starts.filter((e) => e.argv?.includes('--get-regexp') || e.argv?.includes('ls-files')).map((e) => e.sid));
  assert.equal(reads.size, 2 * (count + 1));
  let running = 0;
  let most = 0;
  for (const { event, sid } of events) {
    if (!reads.has(sid) || (event !== 'start' && event !== 'exit')) continue;
    running += event === 'start' ? 1 : -1;
    most = Math.max(most, running);
  }
  assert.ok(most <= 8, `${most} reads ran at once`);
});

const WINDOWS_ONLY = { skip: process.platform !== 'win32' };

test('a lower-case git_config from the caller does not change which filters are read', WINDOWS_ONLY, async (t) => {
  const { dir, marker, command } = fixture(t);
  useFilter(dir, 'f');
  git(dir, 'config', 'filter.f.clean', command('ran'));
  t.after(() => {
    delete process.env.git_config;
  });
  process.env.git_config = join(dir, 'no-config');

  await collectGitState(dir);

  assert.equal(existsSync(marker('ran')), false);
});

test('a lower-case git_dir from the caller does not change which submodule filters are read', WINDOWS_ONLY, async (t) => {
  const { dir, marker } = submoduleWithFilter(t);
  t.after(() => {
    delete process.env.git_dir;
  });
  process.env.git_dir = join(dir, '.git');

  await collectGitState(dir);

  assert.equal(existsSync(marker('ran')), false);
});

test('a submodule with its own user filter command is not compared through the parent command', async (t) => {
  const inner = fixture(t);
  writeFileSync(join(inner.dir, '.gitattributes'), 'f filter=x\n');
  writeFileSync(join(inner.dir, 'f'), 'CONTENT');
  commitAll(inner.dir);
  const outer = fixture(t);
  const sub = addSubmodule(outer.dir, inner.dir, 'sub');
  writeFileSync(join(sub, 'f'), 'content');
  changeStat(join(sub, 'f'));
  const upper = outer.marker('upper.cjs');
  writeFileSync(upper, "process.stdout.write(require('fs').readFileSync(0, 'utf8').toUpperCase());\n");
  const passThrough = outer.marker('pass-through');
  git(outer.dir, 'config', '--file', passThrough, 'filter.x.clean', 'cat');
  globalConfig(
    outer.dir,
    ['filter.x.clean', `'${slashed(process.execPath)}' '${slashed(upper)}'`],
    ['includeIf.gitdir:**/.git/modules/sub.path', slashed(passThrough)],
  );
  git(outer.dir, 'config', 'filter.x.clean', outer.command('repo-ran'));
  const plain = execFileSync('git', ['--no-optional-locks', 'status', '--porcelain'], { cwd: sub, encoding: 'utf8' });
  assert.notEqual(plain, '', 'a plain status in the submodule must see the change');

  const dirty = await dirtyOf(outer.dir);

  assert.equal(existsSync(outer.marker('repo-ran')), false);
  assert.equal(dirty, true);
});

// Global settings that apply only inside the git folder of one submodule.
function onlyInSubmodule(outer: ReturnType<typeof fixture>, name: string, key: string, value: string): [string, string] {
  const file = outer.marker(`settings-of-${name}`);
  git(outer.dir, 'config', '--file', file, key, value);
  return [`includeIf.gitdir:**/.git/modules/${name}.path`, slashed(file)];
}

test('submodules with different user clean commands show the marker', async (t) => {
  const inner = fixture(t);
  writeFileSync(join(inner.dir, 'a.txt'), 'B');
  commitAll(inner.dir);
  const outer = fixture(t);
  addSubmodule(outer.dir, inner.dir, 's');
  const edited = addSubmodule(outer.dir, inner.dir, 't');
  for (const name of ['s', 't']) writeFileSync(join(outer.dir, '.git', 'modules', name, 'info', 'attributes'), '*.txt filter=f\n');
  writeFileSync(join(edited, 'a.txt'), 'b');
  changeStat(join(edited, 'a.txt'));
  const upper = outer.marker('upper-b.cjs');
  writeFileSync(upper, "process.stdout.write(require('fs').readFileSync(0, 'utf8').replace('b', 'B'));\n");
  // The command that hides the edit belongs to the submodule listed last, whose setting git would be given.
  globalConfig(
    outer.dir,
    onlyInSubmodule(outer, 's', 'filter.f.clean', 'cat'),
    onlyInSubmodule(outer, 't', 'filter.f.clean', `'${slashed(process.execPath)}' '${slashed(upper)}'`),
  );
  git(outer.dir, 'config', 'filter.f.required', 'false');

  assert.equal(await dirtyOf(outer.dir), true);
});

// The user has one clean command everywhere, and one more setting that applies in the submodule only.
function submoduleWithOwnSetting(t: TestContext, key: string, value: (outer: ReturnType<typeof fixture>) => string) {
  const inner = fixture(t);
  useFilter(inner.dir, 'f');
  const outer = fixture(t);
  const sub = addSubmodule(outer.dir, inner.dir, 'sub');
  changeStat(join(sub, 'tracked.txt'));
  globalConfig(outer.dir, ['filter.f.clean', 'cat'], onlyInSubmodule(outer, 'sub', key, value(outer)));
  git(outer.dir, 'config', 'filter.f.required', 'false');
  return outer;
}

test('a user process command that only a submodule has shows the marker and is not run', async (t) => {
  const { dir, marker } = submoduleWithOwnSetting(t, 'filter.f.process', (outer) => outer.command('ran'));

  const dirty = await dirtyOf(dir);

  assert.equal(existsSync(marker('ran')), false);
  assert.equal(dirty, true);
});

test('a user required setting that only a submodule has shows the marker', async (t) => {
  const { dir } = submoduleWithOwnSetting(t, 'filter.f.required', () => 'true');

  assert.equal(await dirtyOf(dir), true);
});

test('a filter from the work tree settings is not run', async (t) => {
  const { dir, marker, command } = fixture(t);
  useFilter(dir, 'f');
  git(dir, 'config', 'extensions.worktreeConfig', 'true');
  git(dir, 'config', '--worktree', 'filter.f.clean', command('ran'));
  git(dir, '--no-optional-locks', 'status', '--porcelain');
  assert.equal(existsSync(marker('ran')), true, 'a plain status must run this command');
  rmSync(marker('ran'));
  changeStat(join(dir, 'tracked.txt'));

  const state = await collectGitState(dir);

  assert.equal(existsSync(marker('ran')), false);
  assert.equal(state?.dirty, true);
});
