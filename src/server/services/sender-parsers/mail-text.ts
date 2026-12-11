/**
 * Readable text of one RFC 822 mail: decoded headers and a single-line body.
 * Sender parsers are drafted and applied on this text, so drafting and live ingest see the same thing.
 */
export interface MailText {
  from: string;
  subject: string;
  /** The Date header in ms, or null. */
  date: number | null;
  /** Decoded body (plain text preferred, else HTML without tags), whitespace collapsed to single spaces. */
  body: string;
}

const MAX_BODY = 20_000;

interface Part {
  headers: Map<string, string>;
  body: string;
}

function splitPart(raw: string): Part {
  const normalized = raw.replace(/\r\n/g, '\n');
  const cut = normalized.indexOf('\n\n');
  const head = cut >= 0 ? normalized.slice(0, cut) : normalized;
  const body = cut >= 0 ? normalized.slice(cut + 2) : '';
  const headers = new Map<string, string>();
  let last = '';
  for (const line of head.split('\n')) {
    if (/^[ \t]/.test(line) && last) {
      headers.set(last, `${headers.get(last)} ${line.trim()}`);
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    last = line.slice(0, colon).trim().toLowerCase();
    if (!headers.has(last)) headers.set(last, line.slice(colon + 1).trim());
  }
  return { headers, body };
}

function charsetOf(contentType: string): BufferEncoding {
  const charset = contentType.match(/charset="?([^";\s]+)/i)?.[1]?.toLowerCase() || 'utf-8';
  return /^(iso-8859-1|latin1|windows-1252|us-ascii)$/.test(charset) ? 'latin1' : 'utf8';
}

function decodeQuotedPrintable(text: string, encoding: BufferEncoding): string {
  const joined = text.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < joined.length; i++) {
    const ch = joined[i]!;
    if (ch === '=' && /^[0-9A-Fa-f]{2}$/.test(joined.slice(i + 1, i + 3))) {
      bytes.push(parseInt(joined.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const code = joined.charCodeAt(i);
      if (code < 128) bytes.push(code);
      else bytes.push(...Buffer.from(ch, 'utf8'));
    }
  }
  return Buffer.from(bytes).toString(encoding);
}

function decodeBody(part: Part): string {
  const cte = (part.headers.get('content-transfer-encoding') || '').toLowerCase();
  const encoding = charsetOf(part.headers.get('content-type') || '');
  if (cte.includes('base64')) return Buffer.from(part.body.replace(/\s+/g, ''), 'base64').toString(encoding);
  if (cte.includes('quoted-printable')) return decodeQuotedPrintable(part.body, encoding);
  return part.body;
}

/** RFC 2047 encoded words in a header ("=?UTF-8?B?...?="). */
export function decodeHeader(value: string): string {
  return value.replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_m, charset: string, kind: string, data: string) => {
    const encoding: BufferEncoding = /utf-?8/i.test(charset) ? 'utf8' : 'latin1';
    if (kind.toUpperCase() === 'B') return Buffer.from(data, 'base64').toString(encoding);
    return decodeQuotedPrintable(data.replace(/_/g, ' '), encoding);
  }).replace(/\?=\s+=\?/g, '');
}

const ENTITIES: Record<string, string> = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"',
  ndash: '-', mdash: '-', bull: '•', middot: '·', hellip: '...', zwnj: '', zwj: '', shy: '', copy: '©', reg: '®',
  trade: '™', euro: '€', pound: '£', yen: '¥',
};

export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|head|title)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|\/p|\/div|\/tr|\/td|\/th|\/li|\/h\d|\/table)[^>]*>/gi, ' \n ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&([a-z]+);/gi, (m, name: string) => ENTITIES[name.toLowerCase()] ?? m);
}

function collectText(part: Part, depth = 0): { plain: string[]; html: string[] } {
  const out = { plain: [] as string[], html: [] as string[] };
  const type = (part.headers.get('content-type') || 'text/plain').toLowerCase();
  if (type.startsWith('multipart/') && depth < 6) {
    const boundary = (part.headers.get('content-type') || '').match(/boundary="?([^";]+)"?/i)?.[1];
    if (!boundary) return out;
    const pieces = part.body.split(`--${boundary}`).slice(1);
    for (const piece of pieces) {
      if (piece.startsWith('--')) break;
      const child = collectText(splitPart(piece.replace(/^\r?\n/, '')), depth + 1);
      out.plain.push(...child.plain);
      out.html.push(...child.html);
    }
    return out;
  }
  if (/attachment/i.test(part.headers.get('content-disposition') || '')) return out;
  if (type.startsWith('text/html')) out.html.push(decodeBody(part));
  else if (type.startsWith('text/plain')) out.plain.push(decodeBody(part));
  return out;
}

function looksLikeHtml(text: string): boolean {
  return (text.match(/<\/?(?:html|body|div|table|tr|td|p|br|span|a|img|font)\b/gi) || []).length >= 3;
}

function squash(text: string): string {
  return text.replace(/[​-‍﻿­]/g, '').replace(/\s+/g, ' ').trim();
}

export function mailText(raw: string): MailText {
  const top = splitPart(raw);
  const { plain, html } = collectText(top);
  // Some senders (and some forwarders) put HTML in the text/plain part.
  const plainJoined = plain.join(' ');
  const plainText = squash(looksLikeHtml(plainJoined) ? htmlToText(plainJoined) : plainJoined);
  // Some senders put a stub in text/plain ("view this mail in a browser"); the HTML then carries the receipt.
  const htmlText = squash(htmlToText(html.join(' ')));
  let body = plainText.length >= 200 || !htmlText ? plainText : htmlText;
  if (!body && /<[a-z][^>]*>/i.test(top.body)) body = squash(htmlToText(top.body));
  const dateHeader = top.headers.get('date');
  const parsedDate = dateHeader ? new Date(dateHeader).getTime() : NaN;
  return {
    from: decodeHeader(top.headers.get('from') || ''),
    subject: squash(decodeHeader(top.headers.get('subject') || '')),
    date: Number.isNaN(parsedDate) ? null : parsedDate,
    body: body.slice(0, MAX_BODY),
  };
}

const FREEMAIL = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'yahoo.com', 'icloud.com', 'me.com',
  'proton.me', 'protonmail.com',
]);
const TWO_LEVEL_SUFFIX = /^(com|co|gov|edu|org|net|ac)\.[a-z]{2}$/;

/**
 * Who a parser belongs to: the sender's registrable domain ("mail.shop.example" -> "shop.example"),
 * or the whole address for personal mail providers, where the domain says nothing about the sender.
 */
export function senderKey(from: string): string {
  const address = (from.match(/<([^>]+)>/)?.[1] || from.match(/[^\s<>"]+@[^\s<>"]+/)?.[0] || '').toLowerCase().trim();
  const domain = address.split('@')[1]?.replace(/[>.]+$/, '') || '';
  if (!domain) return '';
  if (FREEMAIL.has(domain)) return address;
  const labels = domain.split('.');
  const keep = labels.length >= 3 && TWO_LEVEL_SUFFIX.test(labels.slice(-2).join('.')) ? 3 : 2;
  return labels.slice(-keep).join('.');
}
