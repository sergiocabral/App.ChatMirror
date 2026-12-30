import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { setProfile } from '../src/core/access.ts';

const cmd = path.resolve('bin/chatmirror');
export async function service(t: test.TestContext) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-shell-'));
  const state = path.join(tmp, 'state');
  process.env.CHATMIRROR_HOME = state;
  const child = spawn(cmd, ['--headless'], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await once(child, 'exit');
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  await once(child.stdout, 'data');
  setProfile('reader', { accounts: ['*'], chats: {}, permissions: ['read'] });
  return tmp;
}
test('declining setup leaves private settings and no integrations', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-empty-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const result = spawnSync(cmd, [], {
    input: 'n\n',
    encoding: 'utf8',
    env: { ...process.env, CHATMIRROR_HOME: tmp },
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Connect an account/);
  assert.ok(fs.existsSync(path.join(tmp, 'settings.json')));
});
test('forced SSH gateway denies shell and file paths. MCP advertises profile-specific tools', async (t) => {
  await service(t);
  const request = (raw: string, input = '') =>
    spawnSync(cmd, ['gateway', 'reader'], {
      encoding: 'utf8',
      env: { ...process.env, SSH_ORIGINAL_COMMAND: raw },
      input,
    });
  assert.equal(request('chatmirror accounts list --json').stdout.trim(), '[]');
  assert.ok(request('bash').status);
  assert.ok(request('chatmirror attachments.download --out /tmp/test').status);
  assert.ok(
    request(
      'chatmirror rpc',
      JSON.stringify({ op: 'accounts.add', args: { account: 'no', provider: 'telegram' } }),
    ).status,
  );
  const transport = new StdioClientTransport({
    command: cmd,
    args: ['gateway', 'reader'],
    env: {
      PATH: process.env.PATH!,
      CHATMIRROR_HOME: process.env.CHATMIRROR_HOME!,
      SSH_ORIGINAL_COMMAND: 'chatmirror mcp',
    },
  });
  const client = new Client({ name: 'reader', version: '1.0' });
  await client.connect(transport);
  t.after(() => client.close());
  assert.deepEqual((await client.listTools()).tools.map((x) => x.name).sort(), [
    'accounts_list',
    'chats_browse',
    'chats_list',
    'chats_usage',
    'messages_list',
    'messages_search',
  ]);
  const reply = await client.callTool({ name: 'accounts_list', arguments: {} });
  assert.deepEqual(reply.content, [{ type: 'text', text: '[]' }]);
});
test('owner tools serialize and a second service is refused', async (t) => {
  await service(t);
  const second = spawnSync(cmd, ['--headless'], { timeout: 2000, encoding: 'utf8' });
  assert.equal(second.status, 2);
  const transport = new StdioClientTransport({
    command: cmd,
    args: ['mcp'],
    env: { PATH: process.env.PATH!, CHATMIRROR_HOME: process.env.CHATMIRROR_HOME! },
  });
  const client = new Client({ name: 'operator', version: '1.0' });
  await client.connect(transport);
  t.after(() => client.close());
  const tools = (await client.listTools()).tools;
  assert.ok(tools.some((tool) => tool.name === 'messages_reply'));
  assert.ok(tools.some((tool) => tool.name === 'cleanup_preview'));
  const destructive = tools.filter((tool) => tool.annotations?.destructiveHint).map((tool) => tool.name);
  assert.ok(['attachments_release', 'messages_delete'].every((name) => destructive.includes(name)));
  assert.equal(
    (await client.callTool({ name: 'accounts_add', arguments: { account: 'example', provider: 'telegram' } }))
      .isError,
    undefined,
  );
  const rows = JSON.parse(execFileSync(cmd, ['accounts', 'list', '--json'], { encoding: 'utf8' }));
  assert.equal(rows[0].days, 30);
});

test('terminal lists conversations and shows messages with sanitized names and IDs', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-menu-'));
  process.env.CHATMIRROR_HOME = path.join(tmp, 'state');
  let app: ReturnType<typeof spawn> | undefined;
  t.after(async () => {
    if (app && app.exitCode === null) {
      app.kill();
      await once(app, 'exit');
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const { Store } = await import('../src/core/store.ts');
  const { Mirror } = await import('../src/modules/mirror.ts');
  const store = new Store();
  const a = store.add('demo', 'telegram', path.join(tmp, 'files'), 30, 0);
  store.run("UPDATE accounts SET identity='demo' WHERE id='demo'");
  const m = new Mirror(store);
  const account = store.account(a.id);
  m.verify(account, true);
  m.ingest(account, {
    id: '42',
    chat: { id: '456', name: 'Example' },
    from: 'Alice',
    mine: false,
    text: 'Hello\x1b[31m',
    at: Date.now(),
  });
  m.react(account, '456', '42', {
    type: 'snapshot',
    observedAt: Date.now(),
    reactions: [{ emoji: '👍', count: 1, actors: [{ id: 'me' }] }],
  });
  m.flush(account);
  store.close();
  const p = spawnSync(cmd, [], {
    encoding: 'utf8',
    input: 'm\ndemo\nl\ni\n1\n\nb\nm\ndemo\nv\n456\nq\n',
    timeout: 4000,
  });
  assert.equal(p.status, 0);
  assert.match(p.stdout, /Recent chats[\s\S]+Example[\s\S]+456[\s\S]+Read only · Example/);
  assert.match(p.stdout, /456.*42\nAlice\n  Hello/);
  assert.ok(!p.stdout.includes('\x1b'));
  assert.match(p.stdout, /Refresh.*extends history/);
  assert.match(p.stdout, /Quit stops this process/);
  assert.match(p.stdout, /service manager may restart/);
  assert.match(p.stdout, /--headless/);
  assert.match(p.stdout, /Reactions · 👍 Me/);
  app = spawn(cmd, ['--headless'], { stdio: ['ignore', 'pipe', 'inherit'] });
  await once(app.stdout!, 'data');
  const args = { account: 'demo', chat: '456' };
  const cli = JSON.parse(
    execFileSync(cmd, ['messages', 'list', '--account', 'demo', '--chat', '456'], { encoding: 'utf8' }),
  );
  assert.equal(cli[0].reactionHistory.length, 1);
  const rpc = JSON.parse(
    execFileSync(cmd, ['rpc'], { input: JSON.stringify({ op: 'messages.list', args }), encoding: 'utf8' }),
  );
  assert.deepEqual(rpc, cli);
  const client = new Client({ name: 'example', version: '1.0' });
  const transport = new StdioClientTransport({
    command: cmd,
    args: ['mcp'],
    env: { PATH: process.env.PATH!, CHATMIRROR_HOME: process.env.CHATMIRROR_HOME! },
  });
  await client.connect(transport);
  try {
    const result = await client.callTool({ name: 'messages_list', arguments: args });
    assert.deepEqual(result.content, [{ type: 'text', text: JSON.stringify(cli) }]);
  } finally {
    await client.close();
  }
});
test('reject a private storage root that would change home permissions', (t) => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-home-'));
  t.after(() => fs.rmSync(tempHome, { recursive: true, force: true }));
  fs.chmodSync(tempHome, 0o750);
  const p = spawnSync(cmd, ['--headless'], {
    encoding: 'utf8',
    timeout: 3000,
    env: { ...process.env, HOME: tempHome, CHATMIRROR_HOME: tempHome },
  });
  assert.equal(p.status, 2);
  assert.match(p.stderr, /dedicated private directory/);
  assert.equal(fs.statSync(tempHome).mode & 0o777, 0o750);
});

test('account blocks group wrapped warnings and distinguish import from attachment queues', async () => {
  const { accountBlock } = await import('../src/interfaces/terminal.ts');
  const row = {
    id: 'demo',
    provider: 'telegram' as const,
    status: 'connecting',
    since: 'all',
    last: null,
    issue: '',
    syncing: false,
    days: 0,
    quota: 0,
    size: 0,
    messages: 11,
    pending: 9,
    waitingForSpace: 0,
    waitingForPhone: 7,
    failed: 0,
    gone: 2,
    skipped: 5,
  };
  for (const columns of [40, 80]) {
    const alias = 'a'.repeat(48);
    const warning = 'Older messages may be missing. ' + 'Check the phone. '.repeat(5);
    const blocks = [
      accountBlock(row, columns),
      accountBlock({ ...row, id: alias, status: 'connected', syncing: true, issue: warning }, columns),
      accountBlock({ ...row, status: 'connected', issue: warning }, columns),
    ];
    assert.match(blocks[0], /connecting/);
    assert.match(
      blocks[0].replace(/\s+/g, ' '),
      /9 pending, 7 of them wait for the phone, 0 failed, 2 no longer available, 5 left out by choice/,
    );
    assert.ok(!blocks[0].includes('Warning'));
    assert.ok(blocks[1].startsWith(alias + '\n'));
    assert.match(blocks[1], /importing/);
    assert.match(blocks[2], /idle[\s\S]+9 pending[\s\S]+Warning/);
    for (const block of blocks)
      for (const line of block.split('\n').slice(1)) {
        assert.ok(line.startsWith('  ') && line.length <= columns);
      }
  }
});
test('wizard retries alias before storage and recomputes the suggestion. Configure previews rename', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-menu-'));
  process.env.CHATMIRROR_HOME = path.join(tmp, 'state');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { Store } = await import('../src/core/store.ts');
  const store = new Store();
  store.add('demo', 'whatsapp', path.join(tmp, 'custom'), 30, 0);
  store.close();
  const run = (input: string) => execFileSync(cmd, [], { input, encoding: 'utf8' });
  const output = run('a\n2\nDEMO\nbad/name\ndemo-tg\n');
  assert.match(output, /demo-wa and demo-tg/);
  assert.match(output, /WhatsApp/);
  assert.equal(output.match(/Mirror directory/g)?.length, 1);
  assert.match(output, /Telegram\/demo-tg/);
  assert.match(run('c\ndemo\nr\ndemo-wa\ny\nq\n'), /Keep custom mirror[\s\S]*Renamed demo → demo-wa/);
});

test('the menu chooses what chats keep, and deletes only what a person confirms', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-menu-'));
  process.env.CHATMIRROR_HOME = path.join(tmp, 'state');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const { Store } = await import('../src/core/store.ts');
  const { Mirror } = await import('../src/modules/mirror.ts');
  const { picked, useLine } = await import('../src/interfaces/terminal.ts');
  const store = new Store();
  store.add('demo', 'telegram', path.join(tmp, 'files'), 0, 0);
  store.add('inbox', 'email', path.join(tmp, 'inbox'), 0, 0);
  store.run("UPDATE accounts SET identity=id WHERE id='demo'");
  const a = store.account('demo'),
    m = new Mirror(store);
  m.verify(a, true);
  const chats = [
    { id: '-1001', name: 'Course library', kind: 'supergroup' },
    { id: '-1002', name: 'Book club', kind: 'supergroup' },
    { id: '-1003', name: 'City news', kind: 'channel' },
  ];
  const file = (n: number, id: string, size: number) =>
    m.ingest(a, {
      ...{ id, chat: chats[n], from: 'Ana', mine: id === 'mine', text: '', at: Date.now() - 1000 },
      media: { name: id + '.bin', mime: '', size },
    });
  const download = async () =>
    (async function* () {
      yield Buffer.alloc(3 * 1024 ** 2);
    })();
  file(0, 'here', 3 * 1024 ** 2);
  await m.fetchOne(a, { download }, () => true);
  file(0, 'mine', 2 * 1024 ** 4);
  file(1, 'book', 1536);
  file(2, 'news', 500);
  await m.flushAll(a);
  store.close();
  const run = (input: string) => {
    const p = spawnSync(cmd, [], { encoding: 'utf8', input: 'c\n' + input, timeout: 6000 });
    assert.equal(p.status, 0);
    return p.stdout.replace(/\s+/g, ' ');
  };
  const states = () => {
    const store = new Store();
    const rows = store.all<{ id: string; download: string }>('SELECT id,download FROM messages ORDER BY id');
    const keeping = store.all<{ scope: string; keep: string }>('SELECT scope,keep FROM keeping');
    store.close();
    return [Object.fromEntries(rows.map((r) => [r.id, r.download])), keeping.map((r) => [r.scope, r.keep])];
  };
  // By type, and Enter keeps the files that are here.
  const first = run('demo\nk\nt\n3\nt\n\nb\nq\n');
  assert.match(first, /Direct chats: everything · Groups: everything · Supergroups: everything · Channels/);
  assert.match(
    first,
    /1 Course library Supergroup · everything 3 MB here · 2 TB not here · you wrote 1 of 2 2 Book club/,
  );
  assert.match(first, /Saved\. 2 files \(2 TB\) left the queue\./);
  assert.match(first, /still have 1 file \(3 MB\) here\. Once deleted, you can ask Telegram/);
  assert.match(first, /Supergroups: text only/);
  assert.doesNotMatch(first, /Deleted/);
  assert.deepEqual(states(), [
    { book: 'skipped', here: '', mine: 'skipped', news: 'pending' },
    [['supergroup', 'text']],
  ]);
  // Several chats at once, then one of them like its type again, with the files deleted.
  const second = run('demo\nk\n1-2\ne\n1\nl\ndemo\nb\nq\n');
  assert.match(second, /Saved\. 2 files \(2 TB\) entered the queue\./);
  assert.match(second, /Supergroup · everything, chosen for this chat/);
  assert.match(second, /Deleted 1 file \(3 MB\)\./);
  assert.deepEqual(states()[0], { book: 'pending', here: 'skipped', mine: 'skipped', news: 'pending' });
  // Nothing needs another answer. An empty one changes nothing.
  assert.match(run('demo\nk\n/\nnews\n1\nn\n\nb\nq\n'), /will not be saved.*Continue/);
  assert.deepEqual(states()[1], [
    ['supergroup', 'text'],
    ['-1002', 'everything'],
  ]);
  run('demo\nk\n/\nnews\n1\nn\ny\nb\nq\n');
  assert.equal((states()[1] as string[][]).find(([scope]) => scope === '-1003')![1], 'nothing');
  assert.doesNotMatch(run('inbox\n\nq\n'), /What to keep/);
  assert.deepEqual(picked('1,3-5, 4', 8), [1, 3, 4, 5]);
  for (const typed of ['0', '9', '5-3', '1,', 'x', '1;2']) assert.deepEqual(picked(typed, 8), []);
  const line = useLine(
    {
      ...{ id: '1', label: 'A'.repeat(60), kind: 'direct', keep: 'nothing', own: true, messages: 0, mine: 0 },
      ...{ files: 0, bytes: 0, missing: 0, missingBytes: 0 },
    },
    1,
    40,
  );
  assert.ok(line.split('\n').every((text) => text.length <= 40));
  assert.match(line, /No messages/);
});
test('the menu warns before interrupting history and defaults to cancel', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-wizard-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const output = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { menu } from './src/interfaces/menu.ts';
    import { Api } from './src/interfaces/api.ts';
    import { Sessions } from './src/core/sessions.ts';
    import { Store } from './src/core/store.ts';
    const store = new Store();
    store.settings.mirror=process.env.HOME+'/mirror';
    const sessions=new Sessions(store,async(a,d,h)=>{
      const history=Promise.withResolvers();
      return { start:async()=>h.ready('test'), history:()=>history.promise, close:async()=>history.resolve() };
    });
    await sessions.connect(store.add('demo','whatsapp',undefined,30,0));
    await menu(new Api(sessions));
    await sessions.shutdown();
    store.close();
  `,
    ],
    {
      env: { ...process.env, HOME: tmp, CHATMIRROR_HOME: path.join(tmp, 'state') },
      input: 'c\ndemo\nr\nskip\n\nc\ndemo\nr\ndone\ny\nq\n',
      encoding: 'utf8',
      timeout: 5000,
    },
  );
  assert.equal(output.match(/History synchronization is running/g)?.length, 2);
  assert.match(output, /Rename account and restart synchronization\? \[y\/N\]/);
  assert.doesNotMatch(output, /Renamed demo → skip/);
  assert.match(output, /Renamed demo → done[\s\S]*Reconnection requested/);
});

test('the menu sends, checks a recipient before the text and tries the saved login first', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-compose-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const output = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import fs from 'node:fs';
    import { menu } from './src/interfaces/menu.ts';
    import { Api } from './src/interfaces/api.ts';
    import { Sessions } from './src/core/sessions.ts';
    import { Store } from './src/core/store.ts';
    const store = new Store();
    store.settings.mirror = process.env.HOME + '/mirror';
    let hooks;
    const sessions = new Sessions(store, async (a, dir, h) => {
      hooks = h;
      return {
        start: async (pair) => {
          console.log(pair ? 'New login.' : 'Saved login.');
          fs.writeFileSync(dir + '/login', '');
          h.ready('test');
        },
        history: async () => {},
        close: async () => {},
        resolve: async (target) => ({ id: target, name: 'Ana' }),
        send: async (m) => ({ ...m, id: 's1', from: 'Me', mine: true, at: Date.now() }),
      };
    });
    await sessions.connect(store.add('demo', 'whatsapp', undefined, 30, 1.5 * 1024 ** 2));
    hooks.stopped(false);
    await menu(new Api(sessions));
    console.log('Quota ' + store.account('demo').quota);
    await sessions.shutdown();
    store.close();
  `,
    ],
    {
      env: { ...process.env, HOME: tmp, CHATMIRROR_HOME: path.join(tmp, 'state') },
      input: [
        ...['i', 'demo'],
        ...['m', 'demo', 's', '', '12025550123'],
        ...['m', 'demo', 's', '', '+1 (202) 555-0123', 'Hello', '', 'y'],
        ...['c', 'demo', 's', '', ''],
        'q\n',
      ].join('\n'),
      encoding: 'utf8',
      timeout: 5000,
    },
  );
  assert.match(output, /Saved login\.[\s\S]+Saved login\.\nConnected with the saved login/);
  assert.doesNotMatch(output, /New login|Phone \(\+country code\)/);
  assert.match(output, /Error: Enter \+country and number, or @username\.\n\nAccounts/);
  assert.match(output, /"status": "accepted",\n\s+"chat": "\+12025550123"/);
  assert.match(output, /Quota in MiB \(0 = unlimited\) \[1\.5\]/);
  assert.match(output, /Quota 1572864\n/);
  assert.equal(output.match(/Error:/g)?.length, 1);
});
