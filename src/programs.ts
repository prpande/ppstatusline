import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';

// On Windows a path such as `\tools` or `C:tools` still depends on the folder a program is started in.
function isFullPath(dir: string): boolean {
  return process.platform === 'win32' ? /^([a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/]+)/i.test(dir) : isAbsolute(dir);
}

// An empty list would still match an empty helper name. No program file can have a name this long.
const NO_TRANSPORT = 'x'.repeat(256);

// For git and gh: no transport may run, and a missing object is never fetched.
export function offlineEnv(): NodeJS.ProcessEnv {
  return { ...process.env, GIT_ALLOW_PROTOCOL: NO_TRANSPORT, GIT_NO_LAZY_FETCH: '1' };
}

// A bare program name can be taken from the folder the program is started in, so only full PATH entries count.
export function findProgram(name: string): string | null {
  const file = process.platform === 'win32' ? `${name}.exe` : name;
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, '$1');
    if (!isFullPath(dir)) continue;
    const path = join(dir, file);
    try {
      if (!statSync(path).isFile()) continue;
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      continue;
    }
  }
  return null;
}
