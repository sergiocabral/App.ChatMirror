import { Store } from './core/store.ts';
import { Sessions } from './core/sessions.ts';
import { PublicError, safeError } from './core/model.ts';
import { Api } from './interfaces/api.ts';
import { listen } from './interfaces/ipc.ts';
import { cli } from './interfaces/cli.ts';
import { menu } from './interfaces/menu.ts';

process.umask(0o077);
async function run() {
  const args = process.argv.slice(2);
  if (args.length && args[0] !== '--headless') {
    await cli(args);
    return;
  }
  let api: Api;
  const server = await listen(() => api);
  const store = new Store();
  const sessions = new Sessions(store);
  api = new Api(sessions);
  const reap = setInterval(() => api.messenger.files.reap(), 60000);
  const signal = Promise.withResolvers<void>();
  const quit = () => signal.resolve();
  for (const event of ['SIGINT', 'SIGHUP', 'SIGTERM'] as const) process.on(event, quit);
  try {
    sessions.boot();
    if (args[0] === '--headless') {
      console.log('ChatMirror ready. Press Ctrl+C to stop.');
      await signal.promise;
    } else await Promise.race([menu(api), signal.promise]);
  } finally {
    clearInterval(reap);
    server.close();
    const timeout = setTimeout(() => process.exit(1), 15000);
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
