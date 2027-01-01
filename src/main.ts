import path from 'node:path';
import { home } from './core/disk.ts';
import { Store } from './core/store.ts';
import { Sessions } from './core/sessions.ts';
import { check, PublicError, safeError } from './core/model.ts';
import { Activity } from './modules/activity.ts';
import { Api } from './interfaces/api.ts';
import { listen } from './interfaces/ipc.ts';
import { cli } from './interfaces/cli.ts';
import { WebServer } from './web/server.ts';
import { menu } from './interfaces/menu.ts';
import { places } from './interfaces/terminal.ts';

process.umask(0o077);
async function run() {
  const args = process.argv.slice(2);
  // Local owner only. Acquire the same socket lock as the sync service, but
  // never connect a provider or accept RPC while rebuilding the archive.
  if (args[0] === 'chats' && args[1] === 'consolidate') {
    const flags = args.slice(2).filter((x) => x !== '--json');
    check(
      flags[0] === '--account' &&
        flags[1] &&
        (flags.length === 2 || (flags.length === 4 && flags[2] === '--confirmation' && flags[3])),
      'Use chats consolidate --account ALIAS [--confirmation TOKEN].',
    );
    const lock = await listen(() => {
      throw new PublicError('Offline maintenance in progress.');
    });
    try {
      const { consolidate } = await import('./modules/consolidate.ts');
      const store = new Store();
      const [, account, , confirmation] = flags;
      try {
        const result = await new Activity(store).record(
          { via: 'command' },
          'owner',
          'chats.consolidate',
          { account, confirmation },
          () => consolidate(store, store.account(account), confirmation),
        );
        console.log(JSON.stringify(result));
      } finally {
        store.close();
      }
    } finally {
      lock.close();
    }
    return;
  }
  if (args.length && args[0] !== '--headless') {
    await cli(args);
    return;
  }
  const headless = args[0] === '--headless';
  let api: Api;
  const server = await listen(() => api);
  // A library copies there what it sends. In the private folder, nothing outlives a sudden end.
  process.env.TMPDIR = path.join(home(), 'uploads');
  const store = new Store();
  const sessions = new Sessions(store);
  api = new Api(sessions);
  const web = (api.web = new WebServer(api));
  const reap = setInterval(() => {
    api.messenger.files.reap();
    api.activity.expire();
  }, 60000);
  const signal = Promise.withResolvers<void>();
  const quit = () => signal.resolve();
  for (const event of ['SIGINT', 'SIGHUP', 'SIGTERM'] as const) process.on(event, quit);
  api.quit = () => {
    const app = { pid: process.pid, headless };
    // The main program of a container would also end whoever asks.
    if (app.pid === 1) return app;
    // The answer leaves first.
    setImmediate(quit);
    if (!headless) console.log('\nClosed by another command.');
    return app;
  };
  try {
    sessions.boot();
    await web.boot();
    if (headless) {
      console.log('ChatMirror ready. Press Ctrl+C to stop.\n' + places(store.mirrors(), home()));
      await signal.promise;
    } else await Promise.race([menu(api), signal.promise]);
  } finally {
    clearInterval(reap);
    server.close();
    const timeout = setTimeout(() => process.exit(1), 15000);
    await web.shutdown();
    await sessions.shutdown();
    api.messenger.files.reap(true);
    store.close();
    clearTimeout(timeout);
  }
  process.exit(0);
}
run().catch((error) => {
  console.error(JSON.stringify({ error: safeError(error) }));
  process.exit(error instanceof PublicError ? 2 : 1);
});
