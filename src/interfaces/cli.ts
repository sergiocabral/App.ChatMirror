import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { actions } from './api.ts';
import { rpc, type Invoke } from './ipc.ts';
import { access } from '../core/access.ts';
import { check, PublicError } from '../core/model.ts';
import { chunkSize } from '../modules/transfer.ts';

export async function uploadFile(call: Invoke, account: string, file: string) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    check(st.isFile() && st.size, 'Select a non-empty regular file.');
    const buf = Buffer.alloc(chunkSize);
    let offset = 0,
      upload: string | undefined;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, st.size - offset), offset);
      check(n, 'File changed during upload.');
      const result = (await call('attachments.upload', {
        account,
        upload,
        name: path.basename(file),
        size: st.size,
        offset,
        data: buf.subarray(0, n).toString('base64'),
      })) as { upload: string; offset: number };
      offset = result.offset;
      upload = result.upload;
    }
    return upload!;
  } finally {
    fs.closeSync(fd);
  }
}
async function downloadFile(call: Invoke, args: Record<string, unknown>, out: string) {
  const fd = fs.openSync(out, 'wx', 0o600);
  let done = false,
    offset = 0;
  try {
    while (!done) {
      const r = (await call('attachments.download', { ...args, offset })) as {
        data: string;
        complete: boolean;
        offset: number;
      };
      fs.writeFileSync(fd, Buffer.from(r.data, 'base64'));
      done = r.complete;
      offset = r.offset;
    }
    return { file: out, bytes: offset };
  } finally {
    fs.closeSync(fd);
    if (!done) fs.rmSync(out, { force: true });
  }
}
export function help() {
  console.log(
    'web status | web start [--port PORT] | web stop\n  Local owner only. Requires a running process. Loopback access grants administration without a login.',
  );
  console.log(
    'Usage: chatmirror <area> <action> [--option value] [--json]\n       chatmirror rpc | mcp | --headless\n',
  );
  console.log(
    'chats consolidate --account ALIAS [--confirmation TOKEN]\n  Offline local owner only. Stop sync before preview and confirmation.',
  );
  for (const [name, a] of Object.entries(actions)) {
    const flags = Object.entries(a.schema.shape).map(([flag, schema]) => {
      const value = '--' + flag.replace(/[A-Z]/g, (x) => '-' + x.toLowerCase());
      return schema.isOptional() ? '[' + value + ']' : value;
    });
    console.log(name.replace('.', ' ') + ' ' + flags.join(' ') + '\n  ' + a.description);
  }
  console.log('\nLocal shortcuts: --file PATH for send/reply, --out PATH for download. JSON is the default.');
  console.log('Erase everything from this computer: npm run destroy, in the folder of this program.');
}
async function input() {
  let body = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    body += chunk.toString();
    check(body.length <= 524288, 'Request is too large.');
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new PublicError('Expected a JSON request with op and args on stdin.');
  }
}
export async function cli(argv: string[]) {
  let profile = 'owner';
  if (argv[0] === 'gateway') {
    profile = argv[1];
    check(profile && profile !== 'owner', 'A dedicated access profile is required.');
    access(profile);
    // The SSH request is data. Never hand it to a shell or accept local file arguments.
    const raw = process.env.SSH_ORIGINAL_COMMAND || '';
    check(/^chatmirror [a-zA-Z0-9_+.@*=, :/-]+$/.test(raw), 'Use chatmirror rpc or chatmirror mcp.');
    argv = raw.trim().split(/ +/).slice(1);
    check(argv[0] !== 'gateway', 'Nested gateways are not allowed.');
  }
  const call = rpc(profile);
  if (argv[0] === 'mcp') {
    await (await import('./mcp.ts')).mcp(profile);
    return;
  }
  if (argv[0] === 'rpc') {
    const { op, args } = await input();
    console.log(JSON.stringify(await call(op, args || {})));
    return;
  }
  if (argv.includes('--help') || argv[0] === 'help') {
    help();
    return;
  }
  if (argv[0] === 'web') {
    check(profile === 'owner', 'Only the local owner can control the web interface.');
    const args = argv.filter((v) => v !== '--json');
    const [, action, flag, n] = args;
    check(
      ['start', 'stop', 'status'].includes(action) &&
        (args.length === 2 ||
          (args.length === 4 && action === 'start' && flag === '--port' && /^\d+$/.test(n))),
      'Use web start [--port PORT], web stop or web status.',
    );
    console.log(JSON.stringify(await call('web.' + action, n ? { port: Number(n) } : {})));
    return;
  }
  const op = argv.slice(0, 2).join('.');
  check(Object.hasOwn(actions, op), 'Unknown command. Use --help.');
  const params: Record<string, unknown> = {};
  let file: string | undefined, out: string | undefined;
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--json') continue;
    check(/^--[a-z][a-z-]*$/.test(k) && i + 1 < argv.length, 'Expected an option and value.');
    const v = argv[++i],
      name = k.slice(2).replace(/-([a-z])/g, (_, s: string) => s.toUpperCase());
    if (name === 'file' || name === 'out') {
      check(profile === 'owner', 'Transfer data using upload/download chunks.');
      if (name === 'file') file = v;
      else out = v;
      continue;
    }
    params[name] = ['days', 'size', 'quota', 'limit', 'offset'].includes(name) ? Number(v) : v;
  }
  if (file) {
    check(op === 'messages.send' || op === 'messages.reply', 'Use --file only with send or reply.');
    params.upload = await uploadFile(call, String(params.account), file);
  }
  if (out) {
    check(op === 'attachments.download', 'Use --out only with download.');
    console.log(JSON.stringify(await downloadFile(call, params, out)));
    return;
  }
  if (['messages.send', 'messages.reply'].includes(op) && !params.key) {
    check(profile === 'owner', 'Provide a unique --key for remote sends.');
    params.key = randomUUID();
    console.error('Request key: ' + params.key);
  }
  console.log(JSON.stringify(await call(op, params)));
}
