import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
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
