import { sessionDir } from '../core/disk.ts';
import { check, type Account } from '../core/model.ts';
import { checkDirectory, commitMaintenance, exists, profileChanges, type Move } from '../core/maintenance.ts';
import type { Store } from '../core/store.ts';

export function renamePlan(s: Store, a: Account, id: string) {
  s.validateAlias(id);
  if (a.identity) checkDirectory(a.root);
  if (a.active === 1) checkDirectory(sessionDir(a.id));
  const moves: Move[] = [];
  const planMove = (from: string, to: string) => {
    check(!exists(to), 'Destination already exists. Choose another alias.');
    if (exists(from)) {
      checkDirectory(from);
      moves.push([from, to]);
    }
  };
  planMove(sessionDir(a.id), sessionDir(id));
  const moveDefault = a.root === s.suggested(a.id, a.provider);
  const root = moveDefault ? s.suggested(id, a.provider) : a.root;
  if (moveDefault) {
    s.validateRoot(root);
    planMove(a.root, root);
  }
  const profiles = profileChanges((p) => {
    check(
      ![...p.accounts, ...Object.keys(p.chats)].some((x) => x.toLowerCase() === id.toLowerCase()),
      'An access profile already references the new alias. Review profiles first.',
    );
    p.accounts = p.accounts.map((x) => (x === a.id ? id : x));
    if (Object.hasOwn(p.chats, a.id)) {
      p.chats[id] = p.chats[a.id];
      delete p.chats[a.id];
    }
  });
  return {
    account: a.id,
    newAlias: id,
    identity: a.identity,
    provider: a.provider,
    oldRoot: a.root,
    root,
    moveDefault,
    moves,
    profiles,
  };
}

export function rename(s: Store, plan: ReturnType<typeof renamePlan>) {
  const { account, newAlias, root } = plan;
  commitMaintenance(s, plan, () => {
    s.db.exec('PRAGMA defer_foreign_keys=ON');
    s.run('DELETE FROM consolidation_preview WHERE account=?', account);
    check(
      s.run('UPDATE accounts SET id=?,root=? WHERE id=?', newAlias, root, account).changes === 1,
      'Account changed.',
    );
    // The other tables added since 1.5.0 follow by themselves.
    for (const table of [
      'chats',
      'messages',
      'pages',
      'cuts',
      'requests',
      'garbage',
      'unified',
      'chat_addresses',
      'activity',
    ])
      s.run('UPDATE ' + table + ' SET account=? WHERE account=?', newAlias, account);
  });
  return newAlias;
}
