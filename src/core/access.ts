import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { atomic, filePath, home } from './disk.ts';
import { check, validId } from './model.ts';

export const rights = ['read', 'download', 'send', 'sync', 'manage', 'cleanup'] as const;
export type Right = (typeof rights)[number];
const schema = z.strictObject({
  accounts: z.array(z.string()).min(1),
  chats: z.record(z.string(), z.array(z.string())).default({}),
  permissions: z.array(z.enum(rights)).default(['read']),
});
export type Profile = z.infer<typeof schema>;
const dir = () => path.join(home(), 'profiles');
const filename = (name: string) => {
  check(validId(name) && name !== 'owner', 'Invalid remote profile name.');
  return filePath(dir(), name + '.json');
};
export function setProfile(name: string, data: Profile) {
  const parsed = schema.parse(data);
  atomic(filename(name), JSON.stringify(parsed, null, 2) + '\n');
}
export function dropProfile(name: string) {
  fs.rmSync(filename(name));
}
export function profiles() {
  return fs
    .readdirSync(dir())
    .filter((x) => x.endsWith('.json'))
    .map((x) => x.slice(0, -5));
}
export function access(name: string): Profile {
  if (name === 'owner') return { permissions: [...rights], accounts: ['*'], chats: {} };
  const file = filename(name);
  check(fs.existsSync(file) && !(fs.statSync(file).mode & 0o077), 'Access profile unavailable or insecure.');
  return schema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
}
export function permitted(p: Profile, id: string) {
  return p.accounts.includes('*') || p.accounts.includes(id);
}
export function allowedChats(p: Profile, account: string) {
  return Object.hasOwn(p.chats, account) ? p.chats[account] : undefined;
}
export function allowChat(p: Profile, account: string, chat?: string) {
  const allowed = allowedChats(p, account);
  check(!allowed || (chat && allowed.includes(chat)), 'Conversation is outside this profile.');
}
