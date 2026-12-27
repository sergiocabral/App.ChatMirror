import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { check, clean, GiB } from './model.ts';

// Some systems reach the home folder through a symbolic link. Only what is inside our folders must be real.
export function real(dir: string): string {
  const full = path.resolve(dir),
    parent = path.dirname(full);
  if (fs.existsSync(full)) return fs.realpathSync(full);
  return parent === full ? full : path.join(real(parent), path.basename(full));
}
export const home = () => {
  const dir = real(process.env.CHATMIRROR_HOME || path.join(os.homedir(), '.chatmirror'));
  const clone = path.resolve(import.meta.dirname, '../..'),
    user = real(os.homedir());
  check(
    dir !== '/' &&
      dir !== user &&
      dir !== clone &&
      !dir.startsWith(clone + '/') &&
      !clone.startsWith(dir + '/') &&
      !user.startsWith(dir + '/'),
    'Choose a dedicated private directory outside the clone.',
  );
  return dir;
};
export const socketPath = () => path.join(home(), 'control.sock');
export const sessionDir = (id: string) => path.join(home(), 'sessions', id);
export function directory(dir: string) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  check(st.isDirectory() && fs.realpathSync(dir) === dir, 'Use a real directory without symlinks.');
  return dir;
}
export function privateDir(dir: string) {
  directory(dir);
  check(fs.statSync(dir).uid === process.getuid!(), 'Private storage must belong to this user.');
  fs.chmodSync(dir, 0o700);
  return dir;
}
export function within(root: string, p: string) {
  const f = path.resolve(root, p);
  check(f.startsWith(root + path.sep), 'Unsafe file path.');
  return f;
}
// Replacing or removing a file does not touch its other links, such as the one of a backup. Reading does.
export function filePath(root: string, p: string, linked = false) {
  const f = within(root, p);
  check(fs.realpathSync(path.dirname(f)) === path.dirname(f), 'Symlink in storage path.');
  const st = fs.lstatSync(f, { throwIfNoEntry: false });
  check(!st || (st.isFile() && (linked || st.nlink === 1)), 'Expected a regular, unlinked file.');
  return f;
}
export function atomic(file: string, data: string) {
  const tmp = path.join(path.dirname(file), '.cm-' + randomUUID());
  try {
    fs.writeFileSync(tmp, data, { mode: 0o600, flag: 'wx', flush: true });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
export const hash = (s: string) => createHash('sha256').update(s).digest('hex');
// Existing attachments depend on this exact result.
export const label = (s: string, unsafe = /[^\p{L}\p{N}._ -]+/gu) =>
  Array.from(clean(s).replace(unsafe, '_').trim().replace(/^\.+/, '') || 'unknown')
    .slice(0, 35)
    .join('');
// Many alphabets write vowels as separate marks.
export const folderName = (s: string) => label(s, /[^\p{L}\p{M}\p{N}._ -]+/gu);
export const free = (dir: string) => {
  const st = fs.statfsSync(dir);
  return st.bavail * st.bsize;
};
export function initStorage() {
  privateDir(home());
  for (const folder of ['profiles', 'sessions', 'uploads']) privateDir(path.join(home(), folder));
  const settings = path.join(home(), 'settings.json');
  if (!fs.existsSync(settings))
    atomic(
      settings,
      JSON.stringify({ reserveBytes: GiB, mirror: path.join(os.homedir(), 'ChatMirror') }, null, 2) + '\n',
    );
  const s = JSON.parse(fs.readFileSync(settings, 'utf8'));
  check(
    Number.isSafeInteger(s.reserveBytes) &&
      s.reserveBytes >= 0 &&
      typeof s.mirror === 'string' &&
      path.isAbsolute(s.mirror),
    'Invalid settings.json.',
  );
  // Invalid or missing preferences must never turn on a listener.
  const port = s.web?.port;
  const valid = Number.isInteger(port) && port >= 1024 && port <= 65535;
  s.web = { enabled: valid && s.web.enabled === true, port: valid ? port : 8787 };
  return s as { reserveBytes: number; mirror: string; web: { enabled: boolean; port: number } };
}
