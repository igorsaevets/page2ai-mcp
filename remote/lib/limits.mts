// Abuse controls of the Node server (server.mts): who a request comes from, how many requests a client
// may make per minute, and how many conversions may run at once. Pure: no I/O, so tests drive it with
// their own clock. The Vercel function (api/mcp.ts) keeps its own per-instance limiter.
//
// One process holds the only window here, so the global cap is a cap on the whole endpoint. ChatGPT,
// Claude and Gemini call MCP servers from their companies' servers, so many users share a few of their
// addresses: addresses in the platforms' published egress ranges (lib/platform-ranges.json) get a larger
// per-IP bucket and may use every conversion slot. IPv6 clients are counted per prefix (/64 by default): one
// subscriber usually holds a whole /64 and could otherwise rotate addresses inside it.
import { BlockList, isIP } from 'node:net';

export interface PlatformRanges {
  [platform: string]: readonly string[];
}

export interface Client {
  /** Rate-limit key: the IPv4 address, the IPv6 prefix, or "unknown". */
  key: string;
  /** "openai" / "anthropic" / "google" when the address is in that platform's published egress ranges. */
  platform: string | null;
}

const toBlockList = (cidrs: readonly string[]): BlockList => {
  const list = new BlockList();
  for (const cidr of cidrs) {
    const [address, bits] = cidr.split('/');
    const family = isIP(address);
    if (family === 0) throw new TypeError(`not an IP range: ${cidr}`);
    const type = family === 4 ? 'ipv4' : 'ipv6';
    if (bits === undefined) list.addAddress(address, type);
    else list.addSubnet(address, Number(bits), type);
  }
  return list;
};

// Eight 16-bit groups of an IPv6 address (an embedded dotted IPv4 tail included), or null.
export const ipv6Groups = (address: string): number[] | null => {
  if (isIP(address) !== 6) return null;
  let text = address.toLowerCase().split('%')[0];
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4[1].split('.').map(Number);
    text = text.slice(0, -v4[1].length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split('::');
  const left = head ? head.split(':') : [];
  const right = tail === undefined ? [] : tail ? tail.split(':') : [];
  const fill = tail === undefined ? 0 : 8 - left.length - right.length;
  const groups = [...left, ...Array(fill).fill('0'), ...right].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
};

export class ClientResolver {
  private readonly lists: [string, BlockList][];
  private readonly ipv6Prefix: number;

  // Plain fields, no parameter properties: Node runs this file by stripping types only.
  constructor(ranges: PlatformRanges, ipv6Prefix = 64) {
    if (!Number.isInteger(ipv6Prefix) || ipv6Prefix < 1 || ipv6Prefix > 128) {
      throw new TypeError(`IPv6 prefix length out of range: ${ipv6Prefix}`);
    }
    this.ipv6Prefix = ipv6Prefix;
    this.lists = Object.entries(ranges).map(([name, cidrs]) => [name, toBlockList(cidrs)]);
  }

  resolve(rawIp: string | null | undefined): Client {
    let ip = (rawIp ?? '').trim();
    const groups = ipv6Groups(ip);
    // An IPv4-mapped IPv6 address (::ffff:a.b.c.d) is that IPv4 client.
    if (groups && groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
      ip = [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join('.');
    }
    const family = isIP(ip);
    if (family === 0) return { key: 'unknown', platform: null };
    const type = family === 4 ? 'ipv4' : 'ipv6';
    const platform = this.lists.find(([, list]) => list.check(ip, type))?.[0] ?? null;
    if (family === 4) return { key: ip, platform };
    const g = ipv6Groups(ip)!;
    const bits = this.ipv6Prefix;
    const masked = g.map((value, i) => {
      const keep = Math.max(0, Math.min(16, bits - i * 16));
      return keep === 0 ? 0 : value & (0xffff << (16 - keep)) & 0xffff;
    });
    return { key: `${masked.map((v) => v.toString(16)).join(':')}/${bits}`, platform };
  }
}

export interface RateLimits {
  perIp: number;
  perPlatformIp: number;
  global: number;
  windowMs?: number;
}

// Fixed one-minute windows, as on Vercel. A client with a live window is checked against it first, so one past its own
// limit is refused without spending the global window that every caller shares; until 2026-12-26 every request
// counted against the global window first (the T408 audit found it on Vercel, and this is the same order). A client
// without a live window meets the global window first and gets its own only when that passes, so address rotation
// cannot add more than the global limit of new windows a minute.
export class RateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();
  private globalWindow = { count: 0, resetAt: 0 };
  private readonly windowMs: number;
  private readonly limits: RateLimits;

  constructor(limits: RateLimits) {
    this.limits = limits;
    this.windowMs = limits.windowMs ?? 60_000;
  }

  /** true when the request may go ahead. */
  take(client: Client, now = Date.now()): boolean {
    if (now > this.globalWindow.resetAt) this.globalWindow = { count: 0, resetAt: now + this.windowMs };
    const limit = client.platform ? this.limits.perPlatformIp : this.limits.perIp;
    const entry = this.hits.get(client.key);
    const live = entry !== undefined && now <= entry.resetAt;
    if (live) {
      entry.count += 1;
      if (entry.count > limit) return false;
    }
    this.globalWindow.count += 1;
    if (this.globalWindow.count > this.limits.global) return false;
    if (!live) {
      // Bounded memory under address rotation: drop expired windows only, never live ones.
      if (this.hits.size > 10_000) {
        for (const [key, value] of this.hits) if (now > value.resetAt) this.hits.delete(key);
      }
      this.hits.set(client.key, { count: 1, resetAt: now + this.windowMs });
      return limit >= 1;
    }
    return true;
  }

  /**
   * Why take() just refused this client, and when the window that refused it ends. Call it right after a
   * false from take(): the client's own live window is checked first, as take() does.
   */
  refusal(client: Client, now = Date.now()): RateRefusal {
    const limit = client.platform ? this.limits.perPlatformIp : this.limits.perIp;
    const entry = this.hits.get(client.key);
    if (entry && now <= entry.resetAt && entry.count > limit) {
      return { scope: 'client', limit, retryAfterMs: Math.max(0, entry.resetAt - now) };
    }
    if (this.globalWindow.count > this.limits.global) {
      return { scope: 'global', limit: this.limits.global, retryAfterMs: Math.max(0, this.globalWindow.resetAt - now) };
    }
    return { scope: 'client', limit, retryAfterMs: Math.max(0, (entry?.resetAt ?? now) - now) };
  }
}

export interface RateRefusal {
  /** "global": the whole endpoint is at its cap; "client": this client's address (or IPv6 prefix) is. */
  scope: 'global' | 'client';
  /** Requests a window allows at that scope. */
  limit: number;
  retryAfterMs: number;
}

// Conversions running at once: a few 10 MB pages must not exhaust the container's memory. A client may
// hold perClient slots; a platform address (many users behind it) may hold all of them.
// A call that finds no free slot can wait for one (wait()), in the order calls came (T392: calls refused as busy
// at once while the slot they needed came free 1 to 6 s later, and their clients did not try again). The queue
// is bounded: at most maxWaiting calls, and a client that is not a platform address at most a quarter of them,
// so one address cannot fill it.
interface Waiter { client: Client; done: (release: (() => void) | null) => void }

export class ConcurrencyGate {
  private total = 0;
  private readonly perKey = new Map<string, number>();
  private readonly waiters: Waiter[] = [];
  private readonly max: number;
  private readonly perClient: number;
  private readonly maxWaiting: number;

  constructor(max: number, perClient: number, maxWaiting = 0) {
    this.max = max;
    this.perClient = perClient;
    this.maxWaiting = maxWaiting;
  }

  get active(): number {
    return this.total;
  }

  get waiting(): number {
    return this.waiters.length;
  }

  private fits(client: Client): boolean {
    return this.total < this.max && (this.perKey.get(client.key) ?? 0) < (client.platform ? this.max : this.perClient);
  }

  private grant(client: Client): () => void {
    this.total += 1;
    this.perKey.set(client.key, (this.perKey.get(client.key) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.total -= 1;
      const left = (this.perKey.get(client.key) ?? 1) - 1;
      if (left <= 0) this.perKey.delete(client.key);
      else this.perKey.set(client.key, left);
      this.serve();
    };
  }

  // A freed slot goes to the first waiting call that may take it; one whose own client holds all the slots it may
  // hold keeps its place, and the calls behind it are served past it.
  private serve(): void {
    for (let i = 0; i < this.waiters.length && this.total < this.max;) {
      const waiter = this.waiters[i];
      if (!this.fits(waiter.client)) { i += 1; continue; }
      this.waiters.splice(i, 1);
      waiter.done(this.grant(waiter.client));
    }
  }

  /** A release function, or null when the endpoint or this client is at its limit. */
  acquire(client: Client): (() => void) | null {
    return this.fits(client) ? this.grant(client) : null;
  }

  /**
   * As acquire(), but with no free slot the call waits up to `ms` for one. Null when none came free in time, when
   * the queue (or this client's share of it) is full, or when `signal` aborts the wait.
   */
  wait(client: Client, ms: number, signal?: AbortSignal): Promise<(() => void) | null> {
    const now = this.acquire(client);
    if (now || ms <= 0 || signal?.aborted || this.waiters.length >= this.maxWaiting) return Promise.resolve(now);
    const share = client.platform ? this.maxWaiting : Math.max(1, Math.floor(this.maxWaiting / 4));
    if (this.waiters.filter((w) => w.client.key === client.key).length >= share) return Promise.resolve(null);
    return new Promise((resolve) => {
      const leave = (): void => {
        const at = this.waiters.indexOf(waiter);
        if (at < 0) return;
        this.waiters.splice(at, 1);
        waiter.done(null);
      };
      const timer = setTimeout(leave, ms);
      const waiter: Waiter = {
        client,
        done: (release) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', leave);
          resolve(release);
        },
      };
      signal?.addEventListener('abort', leave, { once: true });
      this.waiters.push(waiter);
    });
  }
}
