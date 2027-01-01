import net from 'node:net';
import fs from 'node:fs';
import { socketPath, home, privateDir } from '../core/disk.ts';
import { check, PublicError, safeError } from '../core/model.ts';
import type { Door } from '../modules/activity.ts';
import type { Api } from './api.ts';

export type Invoke = (op: string, args: Record<string, unknown>) => Promise<unknown>;

// An MCP server also tells which program it serves.
export function rpc(profile: string, mcp?: () => string | undefined): Invoke {
  return (op, args) =>
    new Promise((resolve, reject) => {
      const socket = net.connect(socketPath());
      let text = '';
      socket.setEncoding('utf8');
      socket.on('error', () =>
        reject(new PublicError('ChatMirror is not running or its private socket is unavailable.')),
      );
      socket.on('connect', () =>
        socket.write(JSON.stringify({ profile, op, args, ...(mcp && { mcp: mcp() ?? '' }) }) + '\n'),
      );
      socket.on('data', (b) => (text += b));
      socket.on('end', () => {
        try {
          const result = JSON.parse(text);
          if (result.ok) resolve(result.data);
          else reject(new PublicError(result.error));
        } catch {
          reject(new PublicError('No response from service. Check operation status before retrying.'));
        }
      });
    });
}

// Whether something answers there. A socket that a dead process left behind does not, and one whose path is too long
// never opened.
export const running = (file = socketPath()) =>
  new Promise<boolean>((resolve) => {
    const probe = net.connect(file);
    probe.on('error', (e) =>
      resolve(!['ECONNREFUSED', 'ENOENT', 'EINVAL'].includes((e as NodeJS.ErrnoException).code!)),
    );
    probe.on('connect', () => {
      probe.destroy();
      resolve(true);
    });
  });

export async function listen(get: () => Api) {
  const file = socketPath();
  privateDir(home());
  // The system limits this path, and a Mac allows less.
  const longest = process.platform === 'darwin' ? 103 : 106;
  check(Buffer.byteLength(file) <= longest, 'Choose a shorter CHATMIRROR_HOME for the control socket.');
  const server = net.createServer((socket) => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(120000, () => socket.destroy());
    socket.setEncoding('utf8');
    let body = '',
      handled = false;
    socket.on('data', async (chunk) => {
      if (handled) return;
      body += chunk;
      if (body.length > 524288) {
        socket.destroy();
        return;
      }
      if (!body.includes('\n')) return;
      handled = true;
      try {
        const { profile, op, args, mcp } = JSON.parse(body);
        check(typeof profile === 'string' && typeof op === 'string', 'Invalid method.');
        // Only programs come in here, whatever they say about themselves.
        const door: Door = typeof mcp === 'string' ? { via: 'mcp', client: mcp } : { via: 'command' };
        const data = await get().call(profile, op, args, door);
        socket.end(JSON.stringify({ ok: true, data }) + '\n');
      } catch (e) {
        socket.end(JSON.stringify({ ok: false, error: safeError(e) }) + '\n');
      }
    });
  });
  const bind = () =>
    new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(file, () => {
        server.off('error', reject);
        resolve();
      });
    });
  const before = fs.lstatSync(file, { throwIfNoEntry: false });
  if (before) {
    check(before.isSocket(), 'Invalid socket path.');
    check(
      !(await running(file)) && fs.lstatSync(file, { throwIfNoEntry: false })?.ino === before.ino,
      'ChatMirror is already running.',
    );
    fs.unlinkSync(file);
  }
  try {
    await bind();
  } catch {
    throw new PublicError('Another instance is starting, or the control socket cannot be opened.');
  }
  fs.chmodSync(file, 0o600);
  return server;
}
