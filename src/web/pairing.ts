import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { z } from 'zod';
import { check, PublicError, safeError, target, type Pair } from '../core/model.ts';
import type { Api } from '../interfaces/api.ts';

// Use the same encoder as the terminal, without ANSI escapes, a remote image or a URL containing the QR.
const QRCode = createRequire(import.meta.url)('qrcode-terminal/vendor/QRCode') as new (
  version: number,
  level: number,
) => { addData(content: string): void; make(): void; modules: boolean[][] };
const fields = z.strictObject({
  account: z.string(),
  phone: z.string().max(64).transform(target).optional(),
  apiId: z.number().int().positive().optional(),
  apiHash: z.string().max(64).optional(),
  server: z.string().max(256).optional(),
  user: z.string().max(256).optional(),
  password: z.string().max(1024).optional(),
});
type Step = {
  state: 'waiting' | 'connected' | 'error' | 'question' | 'code' | 'qr';
  text?: string;
  // What the provider said before this question.
  note?: string;
  matrix?: boolean[][];
  nonce?: string;
};
type Pairing = {
  id: string;
  step: Step;
  answer?: ReturnType<typeof Promise.withResolvers<string>>;
  abort: AbortController;
  finished: Promise<void>;
  expiry?: NodeJS.Timeout;
};
const over = (job: Pairing) => ['connected', 'error'].includes(job.step.state);

export class Pairings {
  private current?: Pairing;
  async start(api: Api, input: unknown) {
    const { account, ...login } = fields.parse(input);
    const s = api.sessions,
      a = s.s.account(account);
    check(!s.clients.get(account)?.ready, 'Account already connected.');
    check(
      !login.phone || /^\+[1-9]\d{6,14}$/.test(login.phone),
      'Enter the phone number with + and country code.',
    );
    if (a.provider === 'telegram') {
      check(
        login.phone && login.apiId && login.apiHash,
        'Enter your Telegram API ID, API hash and phone number.',
      );
      check(/^[a-f0-9]{32}$/i.test(login.apiHash), 'The API hash has 32 letters and digits.');
    }
    // The page of an earlier one may have been closed or reloaded.
    await this.close();
    const abort = new AbortController();
    let note: string | undefined;
    const job: Pairing = {
      id: randomUUID(),
      step: { state: 'waiting' },
      abort,
      finished: Promise.resolve(),
    };
    this.current = job;
    const active = () => this.current === job && !over(job);
    const pair: Pair = {
      ...login,
      signal: abort.signal,
      qr: (content) => {
        if (!active()) return;
        const qr = new QRCode(-1, 1);
        qr.addData(content);
        qr.make();
        job.step = { state: 'qr', matrix: qr.modules };
      },
      show: (text) => {
        if (!active()) return;
        // WhatsApp shows a code to type on the phone. Telegram comments on its next question.
        if (a.provider === 'whatsapp') job.step = { state: 'code', text };
        else note = text;
      },
      ask: async (text) => {
        check(active() && !job.answer, 'Pairing is no longer available.');
        job.answer = Promise.withResolvers<string>();
        job.step = { state: 'question', text, note, nonce: randomUUID() };
        note = undefined;
        return job.answer.promise;
      },
    };
    const finish = (step: Step) => {
      if (!active()) return;
      job.answer?.reject(new PublicError('Pairing ended.'));
      job.answer = undefined;
      job.step = step;
    };
    const connect = async () => {
      await s.connect(a, pair);
      check(s.clients.get(account)?.ready, 'Pairing interrupted.');
    };
    job.finished = api.activity
      .record({ via: 'page' }, 'owner', 'accounts.connect', { account }, connect)
      .then(
        () => finish({ state: 'connected' }),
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
    if (over(job)) return;
    job.abort.abort();
    job.answer?.reject(new PublicError('Pairing canceled.'));
    await job.finished;
  }
}
