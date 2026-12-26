import { Tokenizer } from 'htmlparser2';
import iconv from 'iconv-lite';

// Anyone can write to a mailbox. Everything here takes linear time on any input.

const plainName = (charset: string) => charset.toLowerCase().replace(/[^a-z0-9]/g, '');
type Decoder = { write: (data: Buffer) => string; end: () => string | undefined };
// Browsers read Latin-1 as windows-1252, which is what most programs send under that name. The converter
// covers older encodings, loose spellings and the byte order of UTF-16.
function decoder(charset = ''): Decoder | undefined {
  // Accents in ASCII mean a wrong declaration. The converter also takes these other names, which are no
  // encodings of an email.
  if (/ascii|^(base64|hex|cesu8)$/.test(plainName(charset))) return;
  try {
    const browser = new TextDecoder(charset);
    if (browser.encoding !== 'utf-16le' || /le$/i.test(charset))
      return { write: (data) => browser.decode(data, { stream: true }), end: () => browser.decode() };
    charset = 'utf-16';
  } catch {
    // Not a name that browsers know.
  }
  return iconv.encodingExists(charset) ? iconv.getDecoder(charset) : undefined;
}
const isUtf8 = (charset = '') => plainName(charset) === 'utf8';
// The text of the beginning of a body, whose last character may be cut.
export function decoded(data: Buffer, charset?: string) {
  const read = (name?: string) => {
    const by = decoder(name);
    return by && by.write(data) + (by.end() ?? '');
  };
  if (!isUtf8(charset)) {
    const text = read(charset);
    if (text !== undefined) return text;
  }
  // Without a valid declaration, UTF-8 recognizes itself. A few broken characters among good ones are still
  // UTF-8.
  const text = new TextDecoder().decode(data, { stream: true });
  let good = 0,
    bad = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0xfffd) bad++;
    else if (code > 0x7f) good++;
  }
  if (good >= bad) return text;
  // A page may tell its own encoding, but not UTF-16 in a tag that was readable without it.
  const [, own] =
    /<meta\s[^>]*?charset\s*=\s*["']?(?!utf|ucs|unicode|csunicode|iso-10646)([\w-]+)/i.exec(
      data.toString('latin1', 0, 4096),
    ) ?? [];
  return read(own) ?? read('windows-1252')!;
}
// The converted file of a body that declares its encoding. Otherwise the exact bytes are the best copy.
export async function* utf8(content: AsyncIterable<Buffer>, charset: string | undefined, page: boolean) {
  const by = decoder(charset);
  // The mark prevails over the old encoding that a converted page still declares.
  if (by && page) yield Buffer.from('\ufeff');
  if (!by || isUtf8(charset)) return yield* content;
  for await (const chunk of content) yield Buffer.from(by.write(chunk));
  yield Buffer.from(by.end() ?? '');
}

// The tokenizer reads their content as text up to the closing tag.
const hidden = new Set(['script', 'style', 'title']);
const paragraphs = new Set('blockquote h1 h2 h3 h4 h5 h6 hr ol p pre table ul'.split(' '));
const rows = new Set(
  'address article aside dd div dl dt figure footer form header li main nav section tr'.split(' '),
);
// The parser above this tokenizer tracks open tags, so a deeply nested message would block the process for
// minutes.
export function htmlText(html: string) {
  const out: string[] = [];
  let skip = false,
    breaks = 2,
    space = true;
  const breakTo = (n: number) => {
    for (; breaks < n; breaks++) out.push('\n');
    space = true;
  };
  const block = (name: string) => {
    if (paragraphs.has(name)) breakTo(2);
    else if (rows.has(name)) breakTo(1);
  };
  const add = (text: string) => {
    if (skip) return;
    const flat = text.replace(/\s+/g, ' ');
    const value = space ? flat.trimStart() : flat;
    if (!value) return;
    out.push(value);
    space = value.endsWith(' ');
    breaks = 0;
  };
  const ignore = () => {};
  const tokens = new Tokenizer(
    {},
    {
      onopentagname(start, end) {
        const name = html.slice(start, end).toLowerCase();
        skip = hidden.has(name);
        if (name === 'br') breakTo(Math.min(2, breaks + 1));
        else if (name === 'td' || name === 'th') add(' ');
        else block(name);
      },
      onselfclosingtag() {
        skip = false;
      },
      onclosetag(start, end) {
        skip = false;
        block(html.slice(start, end).toLowerCase());
      },
      ontext: (start, end) => add(html.slice(start, end)),
      ontextentity: (code) => add(String.fromCodePoint(code)),
      onattribdata: ignore,
      onattribend: ignore,
      onattribentity: ignore,
      onattribname: ignore,
      oncdata: ignore,
      oncomment: ignore,
      ondeclaration: ignore,
      onend: ignore,
      onopentagend: ignore,
      onprocessinginstruction: ignore,
    },
  );
  tokens.write(html);
  tokens.end();
  return out.join('').trim();
}

// Join the lines that the sender's program broke to fit (RFC 3676), except in quotes and signatures.
export const joinLines = (text: string, glue: string) =>
  text.replace(/ \n(?<!^(?:--|>.*) \n)(?!>)/gm, glue).replace(/^ /gm, '');
// Nothing on a page may command the terminal that shows it.
export const printable = (text: string) =>
  text
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
    .trim();
