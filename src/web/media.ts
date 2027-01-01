import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { check, clean } from '../core/model.ts';
import { filePath } from '../core/disk.ts';
import type { Sessions } from '../core/sessions.ts';

const request = z.strictObject({
  account: z.string(),
  chat: z.string(),
  message: z.string(),
  download: z.boolean(),
});
type Link = z.infer<typeof request> & { until: number; identity: string };
// What the page shows by itself, as a part of the conversation.
const inline = /^(image\/(jpeg|png|gif|webp|avif)|audio\/(mpeg|mp4|wav|ogg|webm|aac)|video\/(mp4|webm|ogg))$/;
const typeOf = ({ mime }: { mime: string }) => mime.split(';')[0].toLowerCase();

export class Media {
  private links = new Map<string, Link>();
  issue(s: Sessions, input: unknown) {
    const args = request.parse(input);
    const a = s.s.account(args.account);
    const { media } = s.m.message(a, args.chat, args.message);
    check(media?.file, 'Attachment unavailable.');
    check(args.download || inline.test(typeOf(media)), 'This file only opens as a download.');
    for (const [id, r] of this.links) if (r.until < Date.now()) this.links.delete(id);
    if (this.links.size >= 256) this.links.delete(this.links.keys().next().value!);
    const path = '/media/' + randomUUID();
    this.links.set(path, { ...args, identity: a.identity, until: Date.now() + 15 * 60 * 1000 });
    return { path };
  }
  // Stream only a named attachment in the index. Never accept a filesystem path from HTTP.
  async serve(s: Sessions, req: IncomingMessage, res: ServerResponse) {
    const cap = this.links.get(req.url!);
    check(
      cap && cap.until > Date.now() && !s.maintenance && !s.s.one('SELECT id FROM maintenance'),
      'Media link unavailable.',
    );
    const a = s.s.account(cap.account);
    check(a.identity === cap.identity, 'Account changed.');
    const media = s.m.message(a, cap.chat, cap.message).media;
    check(media?.file, 'Attachment unavailable.');
    const type = typeOf(media);
    const download = cap.download || !inline.test(type);
    const name =
      clean(media.name)
        .replace(/[\/\\\r\n]/g, '_')
        .toWellFormed() || 'Attachment';
    const file = filePath(s.m.dir(a, cap.chat), media.file);
    const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const size = (await handle.stat()).size;
      let start = 0,
        end = size - 1;
      if (req.headers.range) {
        const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
        start = range?.[1] ? Number(range[1]) : Math.max(0, size - Number(range?.[2]));
        end = range?.[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
        if (!range || !Number.isSafeInteger(start) || start > end) {
          res.writeHead(416, { 'Content-Range': 'bytes */' + size }).end();
          return;
        }
        res.statusCode = 206;
        res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + size);
      }
      res.setHeader('Content-Type', download ? 'application/octet-stream' : type);
      res.setHeader(
        'Content-Disposition',
        (download ? 'attachment' : 'inline') +
          "; filename*=UTF-8''" +
          encodeURIComponent(name).replaceAll("'", '%27'),
      );
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Length', end - start + 1);
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      if (!size) {
        res.end();
        return;
      }
      await pipeline(handle.createReadStream({ start, end, autoClose: false }), res);
    } finally {
      await handle.close();
    }
  }
}
