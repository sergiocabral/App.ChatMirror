import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { access, profiles, setProfile, type Profile } from './access.ts';
import { hash } from './disk.ts';
import { check } from './model.ts';
import type { Store } from './store.ts';

export type Move = [string, string];
export type Change = { name: string; before: Profile; after: Profile };
export function profileChanges(edit: (profile: Profile) => void) {
  const changes: Change[] = [];
  for (const name of profiles().sort()) {
    const before = access(name),
      after = structuredClone(before);
    edit(after);
    if (JSON.stringify(before) !== JSON.stringify(after)) changes.push({ name, before, after });
  }
  return changes;
}
export function exists(dir: string) {
  return !!fs.lstatSync(dir, { throwIfNoEntry: false });
}
export function checkDirectory(dir: string) {
  check(fs.lstatSync(dir).isDirectory() && fs.realpathSync(dir) === dir, 'Unsafe maintenance directory.');
}
function move([from, to]: Move) {
  checkDirectory(from);
  checkDirectory(path.dirname(to));
  check(!exists(to), 'Maintenance destination already exists.');
  fs.renameSync(from, to);
  for (const dir of new Set([path.dirname(from), path.dirname(to)])) {
    const fd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
}
type Plan = { moves: Move[]; profiles: Change[]; staging?: string };

// The journal is durable before the first rename. The decision to keep the
// new paths is committed atomically with the index, before retiring originals.
export function recover(s: Store) {
  const row = s.one<{ plan: string; done: number }>('SELECT plan,done FROM maintenance WHERE id=1');
  if (!row) return;
  const plan: Plan = JSON.parse(row.plan);
  if (!row.done) {
    for (const [from, to] of plan.moves.toReversed()) {
      if (!exists(from) && exists(to)) move([to, from]);
    }
    for (const p of plan.profiles) setProfile(p.name, p.before);
    // Subsequent restarts only clean up staging, never reverse a move twice.
    s.run('UPDATE maintenance SET done=1 WHERE id=1');
  }
  if (plan.staging) {
    check(
      /^\.cm-stage-[a-f0-9-]{36}$/.test(path.basename(plan.staging)) &&
        s.one('SELECT id FROM accounts WHERE root=?', path.dirname(plan.staging)),
      'Invalid staging directory.',
    );
    if (exists(plan.staging)) {
      checkDirectory(plan.staging);
      fs.rmSync(plan.staging, { recursive: true });
    }
  }
  s.run('DELETE FROM maintenance WHERE id=1');
}
export function commitMaintenance(s: Store, plan: Plan, update: () => void, prepare?: () => void) {
  check(!s.one('SELECT id FROM maintenance'), 'Maintenance recovery required. Restart ChatMirror.');
  if (plan.staging) check(!exists(plan.staging), 'Staging directory already exists.');
  s.run(
    'INSERT INTO maintenance VALUES(1,?,0)',
    JSON.stringify(prepare ? { staging: plan.staging, moves: [], profiles: [] } : plan),
  );
  try {
    if (prepare) {
      prepare();
      s.run('UPDATE maintenance SET plan=? WHERE id=1', JSON.stringify(plan));
    }
    s.tx(() => {
      for (const m of plan.moves) move(m);
      for (const p of plan.profiles) setProfile(p.name, p.after);
      update();
      s.run('UPDATE maintenance SET done=1 WHERE id=1');
    });
  } finally {
    recover(s);
  }
}
const validity = 300000;
export class Previews {
  pending = new Map<string, { digest: string; until: number }>();
  // The moment of a preview. A relative date keeps its meaning until the confirmation.
  time(token = '') {
    const found = this.pending.get(token);
    return found ? found.until - validity : Date.now();
  }
  verify(input: unknown, token?: string) {
    for (const [k, p] of this.pending) if (p.until <= Date.now()) this.pending.delete(k);
    const digest = hash(JSON.stringify(input));
    if (token) {
      const found = this.pending.get(token);
      this.pending.delete(token);
      check(found?.digest === digest, 'Preview changed or expired. Preview again.');
      return;
    }
    check(this.pending.size < 256, 'Too many previews. Wait for expiry.');
    const confirmation = randomUUID();
    this.pending.set(confirmation, { digest, until: Date.now() + validity });
    return confirmation;
  }
}
