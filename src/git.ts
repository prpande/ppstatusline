import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { findProgram, offlineEnv } from './programs.ts';
import type { GitState } from './types.js';

const execFileP = promisify(execFile);

// Windows reads a variable name in any letter case.
function deleteVariables(env: NodeJS.ProcessEnv, names: string[]): void {
  for (const key of Object.keys(env)) if (names.includes(process.platform === 'win32' ? key.toUpperCase() : key)) delete env[key];
}

function gitEnv(): NodeJS.ProcessEnv {
  const env = offlineEnv();
  // It makes `git config` read that one file instead of the repository's.
  deleteVariables(env, ['GIT_CONFIG']);
  // Each changes what a pathspec such as `:/` matches.
  deleteVariables(env, ['GIT_LITERAL_PATHSPECS', 'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS']);
  return env;
}

// git drops these when it enters a submodule, so the caller's values must not point a submodule read elsewhere.
function submoduleEnv(): NodeJS.ProcessEnv {
  const env = gitEnv();
  deleteVariables(env, ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY']);
  return env;
}

async function execGit(cwd: string, args: string[], env: NodeJS.ProcessEnv = gitEnv(), maxBuffer = 1024 * 1024): Promise<string> {
  const git = findProgram('git');
  if (!git) throw new Error('git not found');
  // Without --no-optional-locks, `status` takes index.lock to refresh the index, and a killed run leaves the lock behind.
  const { stdout } = await execFileP(
    git,
    ['--no-optional-locks', '-c', 'safe.bareRepository=explicit', ...args],
    { cwd, env, windowsHide: true, maxBuffer },
  );
  return stdout;
}

async function runGit(cwd: string, args: string[]): Promise<string | null> {
  try {
    return (await execGit(cwd, args)).trim();
  } catch {
    return null;
  }
}

function limiter(max: number) {
  let free = max;
  const waiting: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (free > 0) free--;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else free++;
    }
  };
}

// Held around one git read, never around the walk below it, which would deadlock.
const submoduleRead = limiter(8);

type FilterSetting = { scope: string; name: string; key: string; value: string | undefined };

const USER_SCOPES = new Set(['system', 'global', 'command']);
const MAX_SUBMODULE_DEPTH = 20;
const MAX_INDEX_LISTING = 256 * 1024 * 1024;

async function filterSettingsOf(dir: string, env: NodeJS.ProcessEnv): Promise<FilterSetting[]> {
  let out: string;
  try {
    out = await execGit(dir, ['config', '-z', '--show-scope', '--get-regexp', '^filter\\..*\\.(clean|process|required)$'], env);
  } catch (err) {
    if ((err as { code?: unknown }).code === 1) return [];
    throw err;
  }
  const fields = out.split('\0');
  const settings: FilterSetting[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const entry = fields[i + 1]!;
    const newline = entry.indexOf('\n');
    const variable = newline < 0 ? entry : entry.slice(0, newline);
    // A name or value that is not UTF-8 cannot be passed back to git unchanged.
    if (entry.includes('\ufffd')) throw new Error('unreadable filter setting');
    const dot = variable.lastIndexOf('.');
    settings.push({
      scope: fields[i]!,
      name: variable.slice('filter.'.length, dot),
      key: variable.slice(dot + 1),
      value: newline < 0 ? undefined : entry.slice(newline + 1),
    });
  }
  return settings;
}

async function submodulesOf(dir: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const out = await execGit(dir, ['-c', 'core.fsmonitor=', '-c', 'core.longpaths=true', 'ls-files', '--stage', '--full-name', '-z', '--', ':/'], env, MAX_INDEX_LISTING);
  const paths = new Set<string>();
  for (const entry of out.split('\0')) {
    if (!entry.startsWith('160000 ')) continue;
    const path = entry.slice(entry.indexOf('\t') + 1);
    // A name that is not UTF-8 cannot be opened from here, though git can enter it.
    if (path.includes('\ufffd')) throw new Error('unreadable submodule path');
    paths.add(path);
  }
  return [...paths];
}

// The filter settings of every checked-out submodule below a work tree, one list for each.
async function submoduleFilterSettings(root: string, paths: string[], depth: number): Promise<FilterSetting[][]> {
  const nested = await Promise.all(
    paths
      .map((path) => join(root, path))
      .filter((dir) => existsSync(join(dir, '.git')))
      .map(async (dir) => {
        if (depth >= MAX_SUBMODULE_DEPTH) throw new Error('submodules nested too deeply');
        const env = submoduleEnv();
        const [own, below] = await Promise.all([
          submoduleRead(() => filterSettingsOf(dir, env)),
          submoduleRead(() => submodulesOf(dir, env)),
        ]);
        return [own, ...(await submoduleFilterSettings(dir, below, depth + 1))];
      }),
  );
  return nested.flat();
}

// A failed check counts as a difference, which costs only the full `status`.
async function indexDiffersFromHead(cwd: string): Promise<boolean> {
  const args = ['-c', 'core.fsmonitor=', '-c', 'core.longpaths=true', 'diff-index', '--cached', '--quiet', '--ignore-submodules=none', 'HEAD'];
  return (await runGit(cwd, args)) === null;
}

// `-c` arguments that leave `status` only the filter commands set by the user.
function filterOverrides(workTrees: FilterSetting[][]): string[] {
  const settings = workTrees.flat();
  const refused = new Set(settings.filter((s) => !USER_SCOPES.has(s.scope)).map((s) => s.name));
  const args: string[] = [];
  for (const name of refused) {
    if (name.includes('=')) throw new Error('filter name cannot be overridden');
    const named = settings.filter((s) => s.name === name);
    const userOf = (list: FilterSetting[], key: string) =>
      list.filter((s) => s.name === name && s.key === key && USER_SCOPES.has(s.scope)).at(-1);
    // One set of overrides reaches every work tree, so the user's settings must be the same in all of them.
    for (const key of ['clean', 'process', 'required']) {
      const values = workTrees.map((list) => {
        const setting = userOf(list, key);
        return setting ? JSON.stringify([setting.value ?? null]) : 'absent';
      });
      if (new Set(values).size > 1) throw new Error('filter differs between work trees');
    }
    const user = (key: string) => userOf(settings, key);
    const clean = user('clean')?.value ?? '';
    const processCommand = user('process')?.value ?? '';
    // git ignores `clean` once `process` is set, even to empty, so `process` is passed only when some scope has it.
    const hasProcess = named.some((s) => s.key === 'process');
    const runs = hasProcess ? processCommand !== '' : clean !== '';
    const required = user('required');
    args.push('-c', `filter.${name}.clean=${clean}`);
    if (hasProcess) args.push('-c', `filter.${name}.process=${processCommand}`);
    // With nothing to run, `required` makes git fail rather than compare unfiltered content.
    args.push('-c', `filter.${name}.required=${!runs ? 'true' : required ? (required.value ?? 'true') : 'false'}`);
  }
  return args;
}

type StatusInputs = {
  top: Promise<string>;
  own: Promise<FilterSetting[]>;
  gitlinks: Promise<string[]>;
  staged: Promise<boolean>;
};

async function readStatus(cwd: string, { top, own, gitlinks, staged }: StatusInputs, fsmonitor: string): Promise<string | null> {
  const status = (workTrees: FilterSetting[][], ...options: string[]) =>
    runGit(cwd, ['-c', fsmonitor, '-c', 'core.longpaths=true', ...filterOverrides(workTrees), 'status', '--porcelain', ...options]);
  try {
    const ownSettings = await own;
    // This one enters no submodule, so it needs no submodule's filter settings.
    const first = await status([ownSettings], '--ignore-submodules=all');
    if (first !== '') return first;
    const paths = await gitlinks;
    // A staged removal of a submodule leaves no gitlink in the listing, and the first `status` hides it.
    if (paths.length === 0 && !(await staged)) return first;
    const nested = await submoduleFilterSettings(await top, paths, 0);
    return await status([ownSettings, ...nested]);
  } catch {
    return null;
  }
}

function parseOriginUrl(url: string | null): string | null {
  if (!url) return null;
  // HTTPS:  https://github.com/owner/name.git
  // HTTPS:  https://github.com/owner/name
  // SSH:    git@github.com:owner/name.git
  // SSH:    ssh://git@github.com/owner/name.git
  const trimmed = url.replace(/\.git$/, '').trim();
  const sshMatch = trimmed.match(/^(?:ssh:\/\/)?(?:[^@]+@)?[^:/]+[:/](.+?)$/);
  if (!sshMatch || !sshMatch[1]) return null;
  const path = sshMatch[1];
  // path may be "owner/name" or "owner/group/name" — keep last two segments
  const parts = path.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  return parts.slice(-2).join('/');
}

export async function collectGitState(cwd: string): Promise<GitState | null> {
  // Only the final newline is cut, since a folder name may end in a space.
  const topLevel = execGit(cwd, ['rev-parse', '--is-inside-work-tree', '--show-toplevel']).then(
    (out) => /^true\n([\s\S]+)\n$/.exec(out)?.[1] ?? '',
    () => '',
  );
  // Started before the top folder is known, so `status` does not wait for one more round of calls.
  const own = filterSettingsOf(cwd, gitEnv());
  const gitlinks = submodulesOf(cwd, gitEnv());
  const staged = indexDiffersFromHead(cwd);
  // A failure is handled where `status` awaits it; not every path gets there.
  own.catch(() => {});
  gitlinks.catch(() => {});
  const [top, watcher] = await Promise.all([topLevel, runGit(cwd, ['config', '--type=bool-or-str', '--get', 'core.fsmonitor'])]);
  if (!top) return null;

  // `status` runs a command named in core.fsmonitor, so it is given only `true` or empty, which is off.
  const fsmonitor = `core.fsmonitor=${watcher === 'true' ? 'true' : ''}`;

  const [branch, originUrl, status, aheadBehind] = await Promise.all([
    runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(cwd, ['remote', 'get-url', 'origin']),
    readStatus(cwd, { top: topLevel, own, gitlinks, staged }, fsmonitor),
    // ahead\tbehind. Returns null if no upstream is tracked.
    runGit(cwd, ['rev-list', '--left-right', '--count', '@{u}...HEAD']),
  ]);

  if (!branch) return null;

  const repo = parseOriginUrl(originUrl);
  // A status that failed or overflowed is unknown, so it is not shown as clean.
  const dirty = status !== '';

  let behind = 0;
  let ahead = 0;
  if (aheadBehind) {
    // git rev-list --left-right --count @{u}...HEAD prints "<behind>\t<ahead>"
    const m = aheadBehind.split(/\s+/);
    behind = Number(m[0] ?? 0) || 0;
    ahead = Number(m[1] ?? 0) || 0;
  }

  return { branch, repo, originUrl, ahead, behind, dirty };
}

export async function getOriginUrl(cwd: string): Promise<string | null> {
  return runGit(cwd, ['remote', 'get-url', 'origin']);
}
