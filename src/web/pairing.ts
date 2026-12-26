import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { check, PublicError, safeError, type Pair } from '../core/model.ts';
import type { Sessions } from '../core/sessions.ts';

// Use the same encoder as the terminal, without ANSI escapes, a remote image or a URL containing the QR.
const QRCode = createRequire(import.meta.url)('qrcode-terminal/vendor/QRCode') as new (
  version: number,
  level: number,
) => { addData(content: string): void; make(): void; modules: boolean[][] };
const fields = z.strictObject({
  account: z.string(),
  phone: z
    .string()
    .regex(/^\+[1-9]\d{6,14}$/)
    .optional(),
  apiId: z.number().int().positive().optional(),
  apiHash: z
    .string()
    .regex(/^[a-f0-9]{32}$/i)
    .optional(),
  server: z.string().max(256).optional(),
  user: z.string().max(256).optional(),
  password: z.string().max(1024).optional(),
});
type Step = {
  state: 'waiting' | 'connected' | 'error' | 'question' | 'code' | 'qr';
  text?: string;
  matrix?: boolean[][];
  nonce?: string;
};
type Pairing = {
  id: string;
  step: Step;
  answer?: ReturnType<typeof Promise.withResolvers<string>>;
  cancel: () => Promise<void>;
  expiry?: NodeJS.Timeout;
};

export class Pairings {
  private current?: Pairing;
  start(s: Sessions, input: unknown) {
    const { account, ...login } = fields.parse(input);
    const a = s.s.account(account);
    check(
      !this.current || ['connected', 'error'].includes(this.current.step.state),
      'Pairing already in progress. Finish or cancel it first.',
    );
    check(
      !s.clients.has(account) && !s.stopping.has(account) && !s.retry.has(account) && !a.paused,
      'Wait for the connection or resume this account.',
    );
    if (a.provider === 'telegram')
      check(
        login.apiId && login.apiHash && login.phone,
        'Enter your Telegram API ID, API hash and phone number.',
      );
    const job: Pairing = { id: randomUUID(), step: { state: 'waiting' }, cancel: async () => {} };
    this.current = job;
    const active = () => this.current === job && !['connected', 'error'].includes(job.step.state);
    const pair: Pair = {
      ...login,
      qr: (content) => {
        if (!active()) return;
        const qr = new QRCode(-1, 1);
        qr.addData(content);
        qr.make();
        job.step = { state: 'qr', matrix: qr.modules };
      },
      show: (text) => {
        if (active()) job.step = { state: 'code', text };
      },
      ask: async (text) => {
        check(active() && !job.answer, 'Pairing is no longer available.');
        job.answer = Promise.withResolvers<string>();
        job.step = { state: 'question', text, nonce: randomUUID() };
        return job.answer.promise;
      },
    };
    const finished = s.connect(a, pair);
    const entry = s.clients.get(account);
    job.cancel = async () => {
      if (entry && s.clients.get(account) === entry && !entry.ready) await s.stop(a, false);
    };
    const finish = (step: Step) => {
      if (!active()) return;
      job.answer?.reject(new PublicError('Pairing ended.'));
      job.answer = undefined;
      job.step = step;
      job.cancel = async () => {};
    };
    void finished.then(
      () => {
        if (entry?.ready && s.clients.get(account) === entry) finish({ state: 'connected' });
        else finish({ state: 'error', text: 'Pairing interrupted.' });
      },
      (error) => finish({ state: 'error', text: safeError(error) }),
    );
    job.expiry = setTimeout(() => {
      if (this.current === job) void this.close();
    }, 300000).unref();
    return { id: job.id };
  }
  async apply(op: string, input: unknown) {
    const { id, nonce, value } = z
      .strictObject({
        id: z.uuid(),
        nonce: z.uuid().optional(),
        value: z.string().min(1).max(4096).optional(),
      })
      .parse(input);
    const job = this.current;
    check(job && id === job.id, 'Pairing expired. Check the account before trying again.');
    if (op === 'pair.cancel') {
      await this.close();
      return {};
    }
    if (op === 'pair.answer') {
      check(job.answer && nonce === job.step.nonce && value, 'This prompt is no longer active.');
      job.step = { state: 'waiting' };
      job.answer.resolve(value);
      job.answer = undefined;
    }
    return job.step;
  }
  async close() {
    const job = this.current;
    if (!job) return;
    this.current = undefined;
    clearTimeout(job.expiry);
    const closing = job.cancel();
    job.answer?.reject(new PublicError('Pairing canceled.'));
    job.step = { state: 'waiting' };
    await closing;
  }
}
