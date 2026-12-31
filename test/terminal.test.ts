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
import { emojiLines, inWindows, places } from '../src/interfaces/terminal.ts';
import { usual } from '../src/modules/reactions.ts';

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
  const quiet = tools.filter((tool) => tool.annotations?.readOnlyHint).map((tool) => tool.name);
  assert.ok(quiet.includes('chats_reactions') && !quiet.includes('messages_react'));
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
    input: 'm\ndemo\nl\ni\n1\n\nb\nm\ndemo\nv\n456\nb\nq\n',
    timeout: 4000,
  });
  assert.equal(p.status, 0);
  assert.match(p.stdout, /Recent chats[\s\S]+Example[\s\S]+456[\s\S]+Messages \/ demo \/ Example · UTC/);
  assert.match(p.stdout, /\n 1  \d{4}-\d\d-\d\d \d\d:\d\d · Alice\n    456 · 42\n    Hello \[31m\n/);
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
    // A path stays in one piece for copying, like the alias.
    const root = '/home/ana/ChatMirror/WhatsApp/' + alias;
    assert.equal(accountBlock({ ...row, root }, columns), blocks[0] + '\n  Folder · ' + root);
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
test('the opening shows where everything is, also in the words of Windows', async (t) => {
  assert.equal(
    places(['/home/ana/ChatMirror'], '/home/ana/.chatmirror', ''),
    `Messages and files   /home/ana/ChatMirror
Logins and database  /home/ana/.chatmirror
  Private: whoever copies it can enter your accounts.
Erase everything     npm run destroy`,
  );
  assert.match(
    places(['/home/ana/ChatMirror', '/mnt/d/work'], '/home/ana/.chatmirror', 'Ubuntu'),
    /Windows +\\\\wsl\.localhost\\Ubuntu\\home\\ana\\ChatMirror\n +\/mnt\/d\/work\n +in Windows +D:\\work\n/,
  );
  assert.equal(inWindows('/mnt/c', 'Ubuntu'), 'C:\\');
  assert.match(
    places(['/Users/ana/ChatMirror'], '/Users/ana/.chatmirror', '', true),
    /\nOn a Mac +Each version/,
  );
  assert.equal(inWindows('/mnt/data/x', 'Debian'), '\\\\wsl.localhost\\Debian\\mnt\\data\\x');

  // The real path, even when the person's folder is reached through a link.
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cm-p-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmp, 'd/ana'), { recursive: true });
  fs.symlinkSync(path.join(tmp, 'd/ana'), path.join(tmp, 'ana'));
  const { CHATMIRROR_HOME, WSL_DISTRO_NAME, ...rest } = process.env;
  const env = { ...rest, HOME: path.join(tmp, 'ana') };
  const seen = `Messages and files   ${tmp}/d/ana/ChatMirror
Logins and database  ${tmp}/d/ana/.chatmirror
`;
  const menu = () => execFileSync(cmd, [], { input: 'q\n', encoding: 'utf8', env });
  assert.ok(menu().includes(seen));
  const child = spawn(cmd, ['--headless'], { stdio: ['ignore', 'pipe', 'inherit'], env });
  t.after(() => child.kill());
  const [text] = await once(child.stdout, 'data');
  assert.ok(String(text).startsWith('ChatMirror ready. Press Ctrl+C to stop.\n' + seen));
  child.kill();
  await once(child, 'exit');

  // An account in a folder that the person chose. Alone, the usual place receives nothing.
  process.env.CHATMIRROR_HOME = path.join(tmp, 'ana/.chatmirror');
  const { HOME } = process.env;
  process.env.HOME = env.HOME;
  const { Store } = await import('../src/core/store.ts');
  const store = new Store();
  process.env.HOME = HOME;
  store.add('work-wa', 'whatsapp', path.join(tmp, 'work'), 30, 0);
  assert.deepEqual(store.mirrors(), [path.join(tmp, 'work')]);
  const alone = menu();
  assert.ok(alone.includes(`Messages and files   ${tmp}/work\nLogins`));
  assert.ok(alone.includes(`\n  Folder · ${tmp}/work\n`));
  store.add('home-wa', 'whatsapp', undefined, 30, 0);
  assert.deepEqual(store.mirrors(), [path.join(tmp, 'd/ana/ChatMirror'), path.join(tmp, 'work')]);
  store.close();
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
  assert.match(second, /Deleted 1 file\./);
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

test('the menu reacts and replies to a message by its number, and leaves it alone at any other answer', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-react-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const note = path.join(tmp, 'note.txt');
  fs.writeFileSync(note, 'Notes');
  const run = (...answers: string[]) => {
    const home = fs.mkdtempSync(path.join(tmp, 'run-'));
    const p = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import fs from 'node:fs';
    import { menu } from './src/interfaces/menu.ts';
    import { Api } from './src/interfaces/api.ts';
    import { Refused } from './src/core/model.ts';
    import { Sessions } from './src/core/sessions.ts';
    import { Store } from './src/core/store.ts';
    const store = new Store();
    store.settings.mirror = process.env.HOME + '/mirror';
    const sessions = new Sessions(store, async (a, dir, hooks) => ({
      start: async () => hooks.ready('test'),
      history: async () => {},
      close: async () => {},
      reactions: async ({ id }) => (id === 'quiet' ? [] : id === 'team' ? ['🔥', '👍'] : undefined),
      react: async (m, emoji) => {
        if (emoji === '💩') throw new Refused('Nobody here takes this one.');
        console.log('REACTED', m.chat.id, m.id, emoji);
        hooks.react(m.chat.id, m.id, {
          type: 'actor',
          actor: { id: 'me', at: Date.now() },
          emoji,
          observedAt: Date.now(),
        });
      },
      send: async (m) => {
        console.log('SENT', m.chat.id, m.reply?.id, m.text, m.attachment?.name);
        return { ...m, id: 's1', from: 'Me', mine: true, at: Date.now() };
      },
    }));
    for (const [id, provider] of [['demo', 'whatsapp'], ['inbox', 'email']])
      await sessions.connect(store.add(id, provider, undefined, 0, 0));
    const add = (chat, id, text, minutes, account = 'demo') =>
      sessions.m.ingest(store.account(account), {
        ...{ id, text, chat: { id: chat, name: chat + ' chat' }, from: 'Ana', mine: false },
        at: Date.UTC(2026, 0, 2, 12, minutes),
      });
    for (let n = 1; n <= 26; n++) add('ana', 'm' + n, 'Text ' + n + (n === 26 ? '\\n\\nLast line' : ''), n);
    add('team', 't1', 'Release', 30);
    add('quiet', 'q1', 'News', 40);
    add('ana@example.com', 'e1', 'Agenda', 50, 'inbox');
    sessions.m.react(store.account('demo'), 'team', 't1', {
      ...{ type: 'snapshot', observedAt: Date.now() },
      reactions: [{ emoji: 'paid:⭐', count: 1, actors: [{ id: 'me' }] }],
    });
    for (const a of store.accounts()) await sessions.m.flushAll(a);
    await menu(new Api(sessions));
    console.log('KEPT ' + JSON.stringify(sessions.m.message(store.account('demo'), 'ana', 'm25').reactions));
    await sessions.shutdown();
    store.close();
  `,
      ],
      {
        env: { ...process.env, HOME: home, CHATMIRROR_HOME: path.join(home, 'state') },
        input: [...answers, 'b', 'b', 'q', ''].join('\n'),
        encoding: 'utf8',
        timeout: 8000,
      },
    );
    assert.equal(p.status, 0, p.stderr);
    return p.stdout;
  };
  const did = (output: string) => output.match(/(REACTED|SENT) .*$/gm) ?? [];
  const open = ['m', 'demo', 'l', '3'];
  // The number is the one on the screen. Each page has numbers of its own.
  const pages = run(...open, 'n', 'n', 'e', '2', '1', 'p', 'e', '2', '3', 'p', 'e', '2', '3');
  assert.match(
    pages,
    /Messages \/ demo \/ ana chat · UTC\n\n 1  2026-01-02 12:26 · Ana\n    Text 26\n    \n    Last line\n\n 2  2026-01-02 12:25 · Ana\n    Text 25\n/,
  );
  assert.match(pages, /\[N\] Older  \[E\] React  \[R\] Reply  \[B\] Back\n> /);
  assert.match(pages, /\n 2  2026-01-02 12:01 · Ana\n    Text 1\n\n\[P\] Newer  \[E\] React/);
  assert.match(
    pages,
    /\[1\] 👍  \[2\] ❤️  \[3\] 😂  \[4\] 😮  \[5\] 😢  \[6\] 🙏\n\[\+\] More  \[Enter\] Cancel\n/,
  );
  assert.deepEqual(did(pages), ['REACTED ana m1 👍', 'REACTED ana m13 😂', 'REACTED ana m25 😂']);
  assert.match(pages, /Reacted 😂\.\n\n\[N\] Older/);
  assert.match(pages, /KEPT \[\{"emoji":"😂","count":1/);
  // Another one takes its place, pasted or from the whole list, and it can leave again.
  const all = run(...open, 'e', '2', '❤', 'e', '2', '+', '9', 'e', '2', '0');
  assert.deepEqual(did(all), ['REACTED ana m25 ❤️', 'REACTED ana m25 👏', 'REACTED ana m25 null']);
  assert.match(all, /\[1\]  👍  .*\[8\]  🤣\n\[9\]  👏/);
  assert.match(all, /\[\+\] More  \[0\] Remove mine  \[Enter\] Cancel/);
  assert.match(all, /Reaction removed\.[\s\S]+KEPT \[\]/);
  // Any other answer changes nothing, and the person stays where they were.
  const wrong = [
    ...['e', '', 'e', '13', 'e', '1', '', 'e', '1', '7', 'e', '1', '0', 'e', '1', 'ok', 'e', '1', '💩'],
    ...['r', '', 'r', '99', 'r', '1', '', '', 'r', '1', 'On my way', '', 'n', 'x'],
  ];
  const kept = run(...open, ...wrong);
  assert.deepEqual(did(kept), []);
  assert.equal(kept.match(/Error: Choose a number from the list\./g)?.length, 4);
  assert.match(kept, /Error: Use one emoji, or the word none to remove your reaction\./);
  assert.match(kept, /Error: Nobody here takes this one\./);
  assert.equal(kept.match(/Messages \/ demo \/ ana chat/g)?.length, 1);
  // Before any of them, an empty answer only goes back.
  const empty = [['f'], ['v'], ['r'], ['r', 'mia'], ['s', '']].flatMap((keys) => ['m', 'demo', ...keys, '']);
  assert.doesNotMatch(run('m', '', ...empty), /Error|Send now/);
  // Without a text and a file there is nothing to confirm.
  assert.doesNotMatch(run(...open, 'r', '1', '', ''), /Send now/);
  assert.match(kept, /KEPT undefined/);
  // A search reaches every chat. A reply takes a text, a file or both.
  const found = run('m', 'demo', 'f', 'text 14', 'r', '1', 'On my way', '', 'y', 'r', '1', '', note, 'y');
  assert.match(found, /Search · text 14 · UTC\n\n 1  2026-01-02 12:14 · Ana\n    ana · m14\n/);
  assert.deepEqual(did(found), ['SENT ana m14 On my way undefined', 'SENT ana m14  note.txt']);
  // The six at hand come from what the chat takes. A star that was paid for is not one to remove.
  const team = run('m', 'demo', 'v', 'team', 'e', '1', '2');
  assert.match(team, /⭐[\s\S]*Message \[1\]: .*\[1\] 👍  \[2\] 🔥\n\[Enter\] Cancel/);
  assert.deepEqual(did(team), ['REACTED team t1 🔥']);
  assert.match(run('m', 'demo', 'v', 'quiet', 'e', '1'), /This chat takes no reactions from here\./);
  // An inbox never sends.
  assert.match(run('m', 'inbox', 'v', 'ana@example.com', 'e'), /Agenda\n\n\[B\] Back\n> \n\[B\] Back\n> /);
});

test('the emojis to choose from fit any width', () => {
  for (const columns of [20, 45, 80, 200]) {
    const lines = emojiLines(usual, columns).split('\n');
    for (const line of lines) {
      // Each emoji takes the room of two letters.
      const numbers = line.match(/ *\[\d+\] +/g)!;
      assert.ok(numbers.join('').length + numbers.length * 2 <= columns, line);
    }
    assert.equal(lines.join().match(/\[/g)!.length, usual.length);
  }
  assert.equal(emojiLines(usual, 80).split('\n').length, 8);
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
