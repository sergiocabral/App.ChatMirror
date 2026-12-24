import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/core/store.ts';
import { Sessions } from '../src/core/sessions.ts';
import { setProfile } from '../src/core/access.ts';
import { Api } from '../src/interfaces/api.ts';
import { conversations, entryLine } from '../src/interfaces/terminal.ts';
import type { Entry } from '../src/modules/browse.ts';

for (const provider of ['whatsapp', 'telegram'] as const)
  test(provider + ' conversation selection, activity, names, known phones and scopes', async (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-browser-'));
    process.env.CHATMIRROR_HOME = path.join(tmp, 'state');
    const s = new Store();
    t.after(() => {
      s.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    });
    const sessions = new Sessions(s);
    const api = new Api(sessions);
    const a = s.add('example', provider, path.join(tmp, 'files'), 0, 0);
    const id = (n: number) => String(800000 + n) + (provider === 'telegram' ? '' : '@lid');
    const account = a.id;
    const receive = (n: number, at: number) => {
      sessions.m.ingest(a, {
        id: String(at),
        at,
        chat: {
          id: id(n),
          name: n < 3 ? '...' : n === 4 ? id(n) : 'José',
          kind: 'user',
          phone: n === 5 ? '5511999990000' : undefined,
        },
        mine: false,
        from: 'Contact',
        text: 'Fixture',
      });
    };
    for (let n = 1; n <= 27; n++) receive(n, 100 + n);
    sessions.m.contact(a, { id: id(28), name: 'Other contact' });
    setProfile('limited', {
      accounts: [account],
      chats: { example: [id(5), id(28)] },
      permissions: ['read'],
    });
    const get = async (args: object = {}, owner = 'owner') =>
      (await api.call(owner, 'chats.browse', { account, ...args })) as { total: number; rows: Entry[] };
    const recent = await get();
    assert.equal(recent.total, 27);
    assert.equal(recent.rows[0].id, id(27));
    assert.equal(new Set(recent.rows.map((r) => r.label)).size, 27);
    assert.ok(recent.rows.every((r) => !r.label.includes(r.id)));
    assert.equal((await get({ view: 'contacts' })).rows[0].last, null);
    assert.equal((await get({ query: 'other' })).total, 1);
    assert.equal((await get({ query: 'jose' })).total, 24);
    assert.equal((await get({ query: '+55 (11) 99999' })).rows[0].id, id(5));
    assert.equal((await get({ query: '800004' })).total, 0);
    assert.equal((await get({ query: 'jose' }, 'limited')).total, 1);
    assert.equal((await get({ view: 'all' }, 'limited')).total, 2);
    assert.equal((await get({ view: 'all', offset: 1, limit: 1 }, 'limited')).rows[0].id, id(28));
    assert.ok(Array.isArray(await api.call('limited', 'chats.list', { account })));
    for (const width of [40, 80]) {
      const line = entryLine({ ...recent.rows[0], label: 'Repeated '.repeat(10) }, 1, false, width);
      assert.ok(line.split('\n').every((x) => x.length <= width));
      assert.ok(!line.includes(id(27)));
    }
    const keys = ['n', 'p', 'c', 'r', '/', 'jose', 'n', 'i', '1', 'b'];
    let selected = '';
    const output: string[] = [];
    await conversations(
      account,
      async () => {
        const key = keys.shift()!;
        if (key === '1') receive(5, 1000);
        return key;
      },
      async (args) => get(args),
      async (row, ids) => {
        assert.equal(ids, true);
        selected = row.id;
      },
      (line) => output.push(line),
    );
    assert.equal(selected, id(15));
    assert.equal(output.filter((line) => line.startsWith('Page 2 of 2')).length, 3);
    assert.ok(output.some((line) => line.includes('Contacts without messages')));
    assert.equal(s.one('SELECT 1 FROM requests'), undefined);
  });
