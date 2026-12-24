import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../src/core/store.ts';
import { sessionDir } from '../src/core/disk.ts';
import { renamePlan, rename } from '../src/modules/aliases.ts';
import { access, setProfile } from '../src/core/access.ts';

function fixture(t: test.TestContext) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-maintenance-'));
  process.env.CHATMIRROR_HOME = path.join(tmp, 'home');
  const store = new Store();
  store.settings.mirror = path.join(tmp, 'mirror');
  store.add('demo', 'whatsapp', undefined, 30, 1000);
  store.run("UPDATE accounts SET active=1,paused=1,identity='self' WHERE id='demo'");
  const a = store.account('demo');
  fs.mkdirSync(a.root, { recursive: true });
  fs.mkdirSync(sessionDir('demo'));
  fs.writeFileSync(path.join(a.root, 'unchanged'), 'bytes');
  setProfile('user', { accounts: ['demo'], chats: { demo: ['a'] }, permissions: ['read'] });
  t.after(() => {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return { store, a };
}

test('default folder moves only on commit, preserving paused state and login', (t) => {
  const { store: s, a } = fixture(t);
  const id = 'demo-wa';
  const plan = renamePlan(s, a, id);
  assert.equal(plan.moveDefault, true);
  fs.mkdirSync(plan.root);
  assert.throws(() => renamePlan(s, a, id), /exists/);
  fs.rmdirSync(plan.root);
  s.db.exec(
    "CREATE TRIGGER refuse BEFORE UPDATE ON accounts BEGIN SELECT RAISE(ABORT,'simulated failure'); END",
  );
  assert.throws(() => rename(s, plan), /simulated/);
  assert.ok(fs.existsSync(sessionDir(a.id)) && !fs.existsSync(sessionDir(id)));
  assert.ok(fs.existsSync(a.root) && !fs.existsSync(plan.root));
  assert.deepEqual(access('user').accounts, [a.id]);
  s.db.exec('DROP TRIGGER refuse');
  rename(s, plan);
  assert.equal(s.account(id).paused, 1);
  assert.equal(s.account(id).root, plan.root);
  assert.equal(fs.readFileSync(path.join(plan.root, 'unchanged'), 'utf8'), 'bytes');
  assert.deepEqual(access('user').chats, { [id]: ['a'] });
  assert.ok(!fs.existsSync(sessionDir(a.id)) && fs.existsSync(sessionDir(id)));
});

test('opening the store reverses a partial move and restores restricted profiles', (t) => {
  const { store: s, a } = fixture(t);
  const plan = renamePlan(s, a, 'demo-wa');
  s.run('INSERT INTO maintenance VALUES(1,?,0)', JSON.stringify(plan));
  fs.renameSync(...plan.moves[0]);
  setProfile('user', plan.profiles[0].after);
  const other = new Store();
  assert.ok(fs.existsSync(sessionDir(a.id)));
  assert.deepEqual(access('user').chats, { demo: ['a'] });
  assert.equal(other.account(a.id).identity, 'self');
  assert.equal(other.one('SELECT * FROM maintenance'), undefined);
  other.close();
});
