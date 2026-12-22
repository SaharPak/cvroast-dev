/**
 * Fetches a visitor-supplied web page without acting as an open proxy: public
 * hosts only (checked again on every redirect), text content only, bounded size
 * and bounded time.
 */

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 4;
const TIMEOUT_MS = 10000;
const TEXT_TYPES = ['text/html', 'application/xhtml+xml', 'text/plain'];
const DNS_URL = 'https://cloudflare-dns.com/dns-query';

// Names that never belong to a public website.
const PRIVATE_SUFFIXES = [
  'localhost', 'local', 'localdomain', 'internal', 'intranet', 'private', 'corp',
  'home', 'lan', 'arpa', 'test', 'example', 'invalid', 'onion', 'alt',
];

// Reserved IPv4 ranges as [network, prefix length].
const PRIVATE_IPV4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
];

/** An error whose message is safe to show to the visitor. */
export class PageFetchError extends Error {
  constructor(code, message, status = 422) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

const blockedHost = () =>
  new PageFetchError('blocked_host', 'That address is not a public website. Paste the job description instead.', 400);

const tooLarge = () =>
  new PageFetchError('too_large', 'That page is too large to read. Paste the job description instead.');

function ipv4ToInt(ip) {
  return ip.split('.').reduce((n, part) => n * 256 + Number(part), 0);
}

export function isPublicIp(ip) {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
    const addr = ipv4ToInt(ip);
    return !PRIVATE_IPV4.some(([network, bits]) => {
      const size = 2 ** (32 - bits);
      return Math.floor(addr / size) === Math.floor(ipv4ToInt(network) / size);
    });
  }

  // IPv6: only global unicast (2000::/3), minus the special-purpose blocks in it.
  const parts = ip.toLowerCase().split(':');
  const first = parseInt(parts[0], 16);
  const second = parseInt(parts[1] || '0', 16);
  if (!(first >= 0x2000 && first <= 0x3fff)) return false;
  if (first === 0x2001 && (second < 0x0200 || second === 0x0db8)) return false; // Teredo etc., docs
  if (first === 0x2002) return false; // 6to4 can embed a private IPv4 address
  if (first === 0x3fff && second < 0x1000) return false; // docs
  return true;
}

/** Parses a URL and rejects anything that is not a plain public web address. */
export function parsePublicUrl(input, base) {
  let url;
  try {
    url = new URL(input, base);
  } catch {
    throw new PageFetchError('invalid_url', 'Please provide a valid URL.', 400);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new PageFetchError('invalid_url', 'Please provide a valid URL.', 400);
  }

  // The URL parser has already turned forms like 0x7f.1 or 2130706433 into dotted IPv4.
  const host = url.hostname.replace(/\.$/, '');
  const isIpLiteral = host.startsWith('[') || /^[\d.]+$/.test(host);
  const isPrivateName = PRIVATE_SUFFIXES.includes(host.split('.').pop());
  if (url.port || url.username || url.password || isIpLiteral || isPrivateName || !host.includes('.')) {
    throw blockedHost();
  }
  return url;
}

async function lookup(host, type, signal) {
  const res = await fetch(`${DNS_URL}?name=${encodeURIComponent(host)}&type=${type}`, {
    signal,
    headers: { Accept: 'application/dns-json' },
  });
  if (!res.ok) throw new Error(`DNS lookup failed (HTTP ${res.status})`);
  const { Answer = [] } = await res.json();
  const recordType = type === 'A' ? 1 : 28;
  return Answer.filter(a => a.type === recordType).map(a => a.data);
}

/** Rejects public-looking names that point at a private address. */
async function assertResolvesPublicly(host, signal) {
  const ips = (await Promise.all([lookup(host, 'A', signal), lookup(host, 'AAAA', signal)])).flat();
  if (!ips.length || !ips.every(isPublicIp)) throw blockedHost();
}

async function readCapped(res) {
  if (Number(res.headers.get('Content-Length')) > MAX_BYTES) {
    await res.body?.cancel();
    throw tooLarge();
  }
  if (!res.body) return '';

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw tooLarge();
    }
    text += decoder.decode(value, { stream: true });
  }
}

/** Returns { body, isHtml } for a public page, or throws PageFetchError. */
export async function fetchPublicPage(input) {
  let url = parsePublicUrl(input);

  // One deadline for DNS, every redirect and the body, so a slow drip cannot hold it open.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const { signal } = controller;

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      await assertResolvesPublicly(url.hostname, signal);

      const res = await fetch(url.href, {
        signal,
        redirect: 'manual',
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; CVRoast/1.0)',
          'Accept': 'text/html,text/plain,application/xhtml+xml',
        },
      });

      const location = res.headers.get('Location');
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel();
        url = parsePublicUrl(location, url);
        continue;
      }

      if (!res.ok) {
        await res.body?.cancel();
        throw new PageFetchError('fetch_failed', `Could not fetch URL (HTTP ${res.status}).`);
      }

      const type = (res.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
      if (!TEXT_TYPES.includes(type)) {
        await res.body?.cancel();
        throw new PageFetchError('unsupported_type', 'That link is not a web page. Paste the job description instead.');
      }

      return { body: await readCapped(res), isHtml: type !== 'text/plain' };
    }
    throw new PageFetchError('too_many_redirects', 'That URL redirects too many times.');
  } catch (err) {
    if (signal.aborted) {
      throw new PageFetchError('fetch_error', 'URL took too long to respond (10s timeout).');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function dropElements(html, tag) {
  const open = new RegExp(`<${tag}\\b`, 'gi');
  const close = new RegExp(`</${tag}\\s*>`, 'gi');
  let out = '';
  let pos = 0;
  for (;;) {
    open.lastIndex = pos;
    const start = open.exec(html);
    if (!start) return out + html.slice(pos);
    out += html.slice(pos, start.index);
    close.lastIndex = open.lastIndex;
    if (!close.exec(html)) return out + html.slice(start.index);
    pos = close.lastIndex;
  }
}

function dropTags(html) {
  let out = '';
  let pos = 0;
  for (;;) {
    const start = html.indexOf('<', pos);
    const end = start < 0 ? -1 : html.indexOf('>', start);
    if (end < 0) return out + html.slice(pos);
    out += html.slice(pos, start) + ' ';
    pos = end + 1;
  }
}

/**
 * Reduces HTML to readable text. Each step scans the page once, so a page built
 * from unclosed tags cannot make it run for quadratic time.
 */
export function htmlToText(html) {
  const body = ['script', 'style', 'nav', 'footer', 'header'].reduce(dropElements, html);
  return dropTags(body)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&');
}
