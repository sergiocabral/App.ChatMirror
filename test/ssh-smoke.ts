// Opt-in loopback check. Uses only throw-away keys and a temporary authorized_keys.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { setProfile } from '../src/core/access.ts';
import { wait } from '../src/core/model.ts';

const tmp = fs.mkdtempSync(path.join(os.homedir(), '.cm-ssh-'));
const tool = path.resolve('bin/chatmirror');
process.env.CHATMIRROR_HOME = path.join(tmp, 'private');
const app = spawn(tool, ['--headless'], { stdio: ['ignore', 'pipe', 'inherit'] });
let sshd: ReturnType<typeof spawn> | undefined;
try {
  await once(app.stdout, 'data');
  setProfile('reader', { accounts: ['*'], permissions: ['read'], chats: {} });
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as net.AddressInfo).port;
  probe.close();
  for (const key of ['host', 'test'])
    execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-q', '-f', path.join(tmp, key)]);
  const known = path.join(tmp, 'known');
  fs.writeFileSync(known, `[127.0.0.1]:${port} ${fs.readFileSync(tmp + '/host.pub', 'utf8')}`);
  if (/[^a-zA-Z0-9_./-]/.test(process.execPath + tool + tmp))
    throw Error('Use a simple path for the SSH smoke test.');
  fs.writeFileSync(
    tmp + '/keys',
    `restrict,command="CHATMIRROR_HOME=${tmp}/private ${process.execPath} ${tool} gateway reader" ${fs.readFileSync(tmp + '/test.pub', 'utf8')}`,
  );
  fs.writeFileSync(
    tmp + '/config',
    `ListenAddress 127.0.0.1
Port ${port}
HostKey ${tmp}/host
PidFile ${tmp}/pid
AuthorizedKeysFile ${tmp}/keys
AllowUsers ${os.userInfo().username}
PasswordAuthentication no
KbdInteractiveAuthentication no
AuthenticationMethods publickey
DisableForwarding yes
PermitTTY no
UsePAM no
StrictModes yes
LogLevel ERROR
`,
  );
  sshd = spawn('/usr/sbin/sshd', ['-De', '-f', tmp + '/config'], { stdio: 'inherit' });
  await wait(350);
  const args = [
    '-T',
    '-F',
    '/dev/null',
    '-i',
    tmp + '/test',
    '-o',
    'IdentitiesOnly=yes',
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=3',
    '-o',
    'StrictHostKeyChecking=yes',
    '-o',
    'UserKnownHostsFile=' + known,
    '-p',
    String(port),
    '127.0.0.1',
  ];
  assert.equal(
    execFileSync('ssh', [...args, 'chatmirror accounts list --json'], { encoding: 'utf8' }).trim(),
    '[]',
  );
  const rpc = spawnSync('ssh', [...args, 'chatmirror rpc'], {
    input: JSON.stringify({ op: 'accounts.list', args: {} }),
    encoding: 'utf8',
  });
  assert.equal(rpc.stdout.trim(), '[]');
  assert.equal(spawnSync('ssh', [...args, 'sh']).status, 2);
  const client = new Client({ name: 'loopback', version: '1.0' });
  try {
    await client.connect(new StdioClientTransport({ command: 'ssh', args: [...args, 'chatmirror mcp'] }));
    assert.equal((await client.listTools()).tools.length, 4);
    assert.deepEqual((await client.callTool({ name: 'accounts_list', arguments: {} })).content, [
      { type: 'text', text: '[]' },
    ]);
  } finally {
    await client.close();
  }
  console.log('SSH CLI, JSON RPC, forced command, shell denial and MCP passed.');
} finally {
  for (const proc of [sshd, app])
    if (proc && proc.exitCode === null && !proc.signalCode) {
      proc.kill();
      await once(proc, 'exit');
    }
  fs.rmSync(tmp, { recursive: true, force: true });
}
