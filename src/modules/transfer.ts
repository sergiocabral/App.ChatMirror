import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { check, GiB, clean, Temporary, type Account, type FileInput } from '../core/model.ts';
import { free, home, filePath } from '../core/disk.ts';
import type { Mirror } from './mirror.ts';

type Upload = {
  owner: string;
  account: string;
  file: FileInput;
  size: number;
  expires: number;
  bytes: number;
  digest: ReturnType<typeof createHash>;
  lock: boolean;
};
export const chunkSize = 192 * 1024;
export function mimeFor(filename: string) {
  const types: Record<string, string> = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.ogg': 'audio/ogg',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.pdf': 'application/pdf',
    '.txt': 'text/plain',
    '.zip': 'application/zip',
  };
  return types[path.extname(filename).toLowerCase()] || 'application/octet-stream';
}
// A file on its way in, and the copies that the WhatsApp library makes of one on its way out.
export const temporary = /^([a-f\d-]{36}\.part|[a-z-]*3EB0[A-F\d]{18}(-enc|-original|\.jpg)?)$/;
export class Transfers {
  m: Mirror;
  pending = new Map<string, Upload>();
  dir = path.join(home(), 'uploads');
  constructor(m: Mirror) {
    this.m = m;
    for (const f of fs.readdirSync(this.dir)) if (temporary.test(f)) fs.rmSync(filePath(this.dir, f));
  }
  reap(all = false) {
    for (const [id, r] of this.pending)
      if ((!r.lock || all) && (all || r.expires < Date.now())) this.remove(id);
  }
  remove(id: string) {
    const r = this.pending.get(id);
    if (r) fs.rmSync(r.file.path, { force: true });
    this.pending.delete(id);
  }
  entry(owner: string, a: Account, id: string) {
    const r = this.pending.get(id);
    // A restart takes the files on their way in with it, and they may come again.
    if (r?.owner !== owner || r.account !== a.id || r.lock || r.expires <= Date.now())
      throw new Temporary('Upload unavailable.');
    return r;
  }
  append(
    owner: string,
    a: Account,
    data: string,
    offset: number,
    upload?: string,
    name?: string,
    size?: number,
  ) {
    const buf = Buffer.from(data, 'base64');
    check(
      buf.length > 0 && buf.length <= chunkSize && buf.toString('base64') === data,
      'Use a non-empty base64 chunk of at most 192 KiB.',
    );
    check(free(this.dir) - buf.length >= this.m.store.settings.reserveBytes, 'Disk reserve reached.');
    if (!upload) {
      check(
        name &&
          clean(name) === name &&
          path.basename(name) === name &&
          !/[\\\/]/.test(name) &&
          name !== '.' &&
          name !== '..',
        'Provide a plain file name.',
      );
      check(
        offset === 0 && size && size >= buf.length && size <= 2 * GiB,
        'Specify the file size, up to 2 GiB, in the first chunk.',
      );
      check(this.pending.size < 32, 'Too many pending transfers.');
      upload = randomUUID();
      const file = { name, mime: mimeFor(name), path: filePath(this.dir, upload + '.part') };
      this.pending.set(upload, {
        owner,
        account: a.id,
        file,
        size,
        bytes: 0,
        expires: 0,
        digest: createHash('sha256'),
        lock: false,
      });
      this.pending.get(upload)!.expires = Date.now() + 900000;
    }
    const r = this.entry(owner, a, upload);
    // Whoever lost the last answer goes on from here.
    if (r.bytes !== offset)
      throw new Temporary('Upload offset mismatch. The next offset is ' + r.bytes + '.');
    check(r.bytes + buf.length <= r.size, 'Upload size mismatch.');
    fs.writeFileSync(r.file.path, buf, { flag: offset ? 'a' : 'wx', mode: 0o600 });
    r.bytes += buf.length;
    r.digest.update(buf);
    r.expires = Date.now() + 900000;
    return {
      upload,
      offset: r.bytes,
      complete: r.bytes === r.size,
      sha256: r.bytes === r.size ? r.digest.copy().digest('hex') : undefined,
    };
  }
  read(a: Account, chat: string, id: string, offset: number) {
    const media = this.m.message(a, chat, id).media;
    check(media?.file, 'Attachment unavailable.');
    const fd = fs.openSync(
      filePath(this.m.dir(a, chat), media.file),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
    );
    try {
      const size = fs.fstatSync(fd).size;
      check(offset < size, 'Offset outside attachment.');
      const buf = Buffer.alloc(Math.min(size - offset, chunkSize));
      const n = fs.readSync(fd, buf, 0, buf.length, offset);
      check(n > 0, 'Unexpected end of file.');
      return {
        name: media.name,
        mime: media.mime,
        size,
        data: buf.subarray(0, n).toString('base64'),
        offset: offset + n,
        complete: offset + n === size,
      };
    } finally {
      fs.closeSync(fd);
    }
  }
}
