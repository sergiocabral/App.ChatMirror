import { Store } from './core/store.ts';
import { Sessions } from './core/sessions.ts';
import { check, PublicError, safeError } from './core/model.ts';
import { Api } from './interfaces/api.ts';
import { listen } from './interfaces/ipc.ts';
import { cli } from './interfaces/cli.ts';
import { WebServer } from './web/server.ts';
import { menu } from './interfaces/menu.ts';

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
      try {
        console.log(JSON.stringify(consolidate(store, store.account(flags[1]), flags[3])));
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
  let api: Api;
  const server = await listen(() => api);
  const store = new Store();
  const sessions = new Sessions(store);
  api = new Api(sessions);
  const web = (api.web = new WebServer(api));
  const reap = setInterval(() => api.messenger.files.reap(), 60000);
  const signal = Promise.withResolvers<void>();
  const quit = () => signal.resolve();
  for (const event of ['SIGINT', 'SIGHUP', 'SIGTERM'] as const) process.on(event, quit);
  try {
    sessions.boot();
    await web.boot();
    if (args[0] === '--headless') {
      console.log('ChatMirror ready. Press Ctrl+C to stop.');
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
