import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

// Start each command as if it were somewhere else. Only what the check reads is different.
function start(t: test.TestContext, change: string, script: string, ...args: string[]) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-system-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { CHATMIRROR_HOME, WSL_DISTRO_NAME, ...env } = process.env;
  const result = spawnSync(
    process.execPath,
    ['--import', 'data:text/javascript,' + encodeURIComponent(change), script, ...args],
    { encoding: 'utf8', input: '', env: { ...env, HOME: home } },
  );
  return { ...result, files: fs.readdirSync(home) };
}
const platform = (name: string) => `Object.defineProperty(process, 'platform', { value: '${name}' })`;
const commands = [['src/start.js'], ['src/destroy.js'], ['bin/chatmirror', 'accounts', 'list']] as const;

test('Windows gets the reason and what to do, and no file is created', (t) => {
  for (const [script, ...args] of commands) {
    const { status, stdout, stderr, files } = start(t, platform('win32'), script, ...args);
    assert.equal(status, 2);
    assert.equal(stdout, '');
    assert.match(
      stderr,
      /^\nChatMirror does not run on Windows\.\n\nWhy: [^]+\nWhat to do: run it in Ubuntu/,
    );
    assert.match(stderr, /wsl --install -d Ubuntu\n[^]+Node\.js 26: +https:[^]+npm install && npm start\n/);
    assert.ok(stderr.includes('You can delete this folder: ' + process.cwd() + '\n'));
    assert.ok(stderr.split('\n').every((line) => line.length <= 80));
    assert.deepEqual(files, []);
  }
});
test('an old Node.js names the version that it needs, and other systems name Linux', (t) => {
  const old = `Object.defineProperty(process.features, 'typescript', { value: undefined });
    Object.defineProperty(process, 'version', { value: 'v18.19.1' })`;
  const { status, stderr, files } = start(t, old, 'src/start.js');
  assert.equal(status, 2);
  assert.match(stderr, /it needs Node\.js 26 and this is v18\.19\.1\.\n/);
  assert.match(stderr, /What to do: install Node\.js 26 from https:/);
  assert.deepEqual(files, []);
  // The right version, with an option that turns off what it needs.
  const off = "Object.defineProperty(process.features, 'typescript', { value: false })";
  const option = start(t, off, 'src/destroy.js');
  assert.equal(option.status, 2);
  assert.match(option.stderr, /and --no-strip-types turns that off\.\n[^]+from NODE_OPTIONS\.\n/);
  const other = start(t, platform('freebsd'), 'src/start.js');
  assert.equal(other.status, 2);
  assert.match(other.stderr, /does not run on this system \(freebsd\)[^]+with Linux\.\n/);
  assert.deepEqual(other.files, []);
});
test('Linux and a Mac go on', (t) => {
  for (const name of ['linux', 'darwin']) {
    const { status, stdout, stderr } = start(t, platform(name), 'src/start.js');
    assert.equal(status, 0, stderr);
    assert.match(stdout, /Connect an account\?/);
    assert.equal(/On a Mac/.test(stdout), name === 'darwin');
  }
});
test('a path that is too long for the socket of a Mac says so there', (t) => {
  const { CHATMIRROR_HOME } = process.env;
  t.after(() => {
    if (CHATMIRROR_HOME === undefined) delete process.env.CHATMIRROR_HOME;
    else process.env.CHATMIRROR_HOME = CHATMIRROR_HOME;
  });
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-long-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // Its own part, the slash before it and the name of the socket.
  const long = path.join(base, 'x'.repeat(104 - base.length - 1 - '/control.sock'.length));
  for (const name of ['linux', 'darwin']) {
    const set = platform(name) + `;process.env.CHATMIRROR_HOME = '${long}'`;
    const { status, stderr } = start(t, set, 'src/start.js');
    assert.equal(status === 0, name === 'linux');
    assert.equal(/Choose a shorter CHATMIRROR_HOME/.test(stderr), name === 'darwin');
  }
});
