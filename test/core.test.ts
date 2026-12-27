import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { folderName, home, label } from '../src/core/disk.ts';
import { Store } from '../src/core/store.ts';
test('profile is private and account roots are disjoint', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-core-'));
  process.env.CHATMIRROR_HOME = path.join(tmp, 'private');
  const store = new Store();
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true });
  });
  assert.equal(fs.statSync(process.env.CHATMIRROR_HOME).mode & 0o777, 0o700);
  store.add('person', 'whatsapp', path.join(tmp, 'files'), 30, 0);
  assert.throws(() => store.add('another', 'telegram', path.join(tmp, 'files', 'inside'), 0, 0));
  assert.throws(() => store.add('../other', 'telegram', undefined, 0, 0));
  assert.equal(store.usage('person').messages, 0);
});

test('a home folder behind a symbolic link works, but nothing inside our folders may be one', (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-link-')));
  const { HOME, CHATMIRROR_HOME } = process.env;
  t.after(() => {
    Object.assign(process.env, { HOME, CHATMIRROR_HOME });
    fs.rmSync(tmp, { recursive: true });
  });
  fs.mkdirSync(path.join(tmp, 'disk/person'), { recursive: true });
  fs.symlinkSync(path.join(tmp, 'disk'), path.join(tmp, 'home'));
  process.env.HOME = path.join(tmp, 'home/person');
  delete process.env.CHATMIRROR_HOME;
  const store = new Store();
  t.after(() => store.close());
  assert.equal(home(), path.join(tmp, 'disk/person/.chatmirror'));
  assert.equal(
    store.add('demo', 'telegram', undefined, 0, 0).root,
    path.join(tmp, 'disk/person/ChatMirror/Telegram/demo'),
  );
  // Still the home folder itself, even under its other name.
  process.env.CHATMIRROR_HOME = path.join(tmp, 'disk/person');
  assert.throws(home, /dedicated private directory/);
});

test('folder names keep the vowel marks of every alphabet', () => {
  for (const name of ['हिन्दी', 'தமிழ்', 'José', 'ภาษาไทย']) assert.equal(folderName(name), name);
  assert.equal(folderName('../a/b'), '_a_b');
  // Files that exist already are found by this name.
  assert.equal(label('हिन्दी'), 'ह_न_द_');
});
