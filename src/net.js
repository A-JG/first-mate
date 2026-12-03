// Who may talk to the dispatcher, and how a phone gets its key.
import { networkInterfaces } from 'node:os';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { isIP } from 'node:net';

// A remote address as Node reports it, reduced to a plain IP, or null when it
// is not one. Only an IPv4-mapped IPv6 prefix is stripped; ports, lists
// and anything else that is not a syntactically valid IP (node:net isIP) are refused.
function ip(addr) {
  if (typeof addr !== 'string') return null;
  const a = addr.toLowerCase();
  const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  const plain = mapped ? mapped[1] : a;
  const family = isIP(plain);
  return family ? { addr: plain, family } : null;
}

const octets = (a) => a.split('.').map(Number);

// First 16-bit groups of a valid IPv6 address, with :: expanded.
function groups(a) {
  const [head, tail = null] = a.split('::');
  const part = (s) => (s ? s.split(':') : []);
  const h = part(head);
  const t = tail === null ? [] : part(tail);
  // An embedded IPv4 tail (e.g. ::ffff:1.2.3.4 written oddly) counts as two groups.
  const fill = Array(Math.max(0, 8 - h.length - t.length - t.filter((g) => g.includes('.')).length)).fill('0');
  return [...h, ...(tail === null ? [] : fill), ...t].map((g) => (g.includes('.') ? 0 : parseInt(g, 16)));
}

export function isLoopback(addr) {
  const p = ip(addr);
  if (!p) return false;
  if (p.family === 4) return octets(p.addr)[0] === 127;
  return p.addr === '::1';
}

// Tailscale hands out 100.64.0.0/10 and fd7a:115c:a1e0::/48.
export function isTailnet(addr) {
  const p = ip(addr);
  if (!p) return false;
  if (p.family === 4) {
    const [a, b] = octets(p.addr);
    return a === 100 && b >= 64 && b <= 127;
  }
  const g = groups(p.addr);
  return g[0] === 0xfd7a && g[1] === 0x115c && g[2] === 0xa1e0;
}

// RFC 1918 IPv4, IPv6 link-local (fe80::/10) and unique-local (fc00::/7).
export function isLan(addr) {
  const p = ip(addr);
  if (!p) return false;
  if (p.family === 4) {
    const [a, b] = octets(p.addr);
    return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  }
  const g = groups(p.addr)[0];
  return (g & 0xffc0) === 0xfe80 || (g & 0xfe00) === 0xfc00;
}

// allow: "tailscale" (default) or "lan" (tailscale plus the home network).
export function allowed(addr, allow = 'tailscale') {
  if (isLoopback(addr) || isTailnet(addr)) return true;
  return allow === 'lan' && isLan(addr);
}

// This machine's addresses a phone can use.
export function addresses() {
  const out = { tailscale: [], lan: [], dns: null };
  for (const list of Object.values(networkInterfaces())) {
    for (const i of list ?? []) {
      if (i.internal) continue;
      if (isTailnet(i.address)) out.tailscale.push(i.address);
      else if (i.family === 'IPv4' && isLan(i.address)) out.lan.push(i.address);
    }
  }
  try {
    const r = spawnSync('tailscale', ['status', '--self', '--json'], { encoding: 'utf8', timeout: 3000 });
    const name = JSON.parse(r.stdout).Self?.DNSName;
    if (name) out.dns = name.replace(/\.$/, '');
  } catch { /* tailscale CLI not available */ }
  out.tailscale.sort((a, b) => a.includes(':') - b.includes(':'));
  return out;
}

// One long-lived key per install, kept in the data folder.
export function loadToken(file) {
  if (existsSync(file)) {
    const t = readFileSync(file, 'utf8').trim();
    if (t.length >= 32) return t;
  }
  const t = randomBytes(24).toString('base64url');
  writeFileSync(file, `${t}\n`, { mode: 0o600 });
  return t;
}

// Both sides must be non-empty strings; the comparison itself is constant time.
export function sameSecret(given, expected) {
  if (typeof given !== 'string' || typeof expected !== 'string' || !given || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Short-lived six-digit codes that a phone trades for the key.
export class Pairing {
  constructor({ ttlMs = 10 * 60 * 1000 } = {}) {
    this.ttlMs = ttlMs;
    this.code = null;
    this.expires = 0;
    this.misses = 0;
  }

  issue() {
    this.code = String(randomInt(0, 1e6)).padStart(6, '0');
    this.expires = Date.now() + this.ttlMs;
    this.misses = 0;
    return { code: this.code, expires: this.expires };
  }

  current() {
    return this.code && Date.now() < this.expires ? { code: this.code, expires: this.expires } : null;
  }

  // One use only; five wrong guesses burn the code. Only a string is a code;
  // spaces and dashes a person types between the digits are ignored.
  redeem(code) {
    if (!this.current()) return false;
    if (typeof code === 'string' && sameSecret(code.replace(/[\s-]/g, ''), this.code)) {
      this.code = null;
      return true;
    }
    this.misses += 1;
    if (this.misses >= 5) this.code = null;
    return false;
  }
}
