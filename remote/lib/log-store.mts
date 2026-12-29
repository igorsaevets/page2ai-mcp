// The container's log store (BL-121). Docker keeps only the running container's log, so a redeploy, a crash or a
// reboot erased every line the operator had not copied yet (privacy.html). This store keeps a second copy
// of the lines worth copying - the "not-read" lines and the request lines that carry a note - in a directory that
// outlives the container: one file per UTC day, only ever appended to, so two runs that overlap (an update that starts
// the new container before it stops the old one) can both write. A line it keeps carries `id`, this run's random name
// and a count, in the log and in the store alike, so the operator's copy takes it once however often it is printed.
// At start the server prints the kept lines once more, each inside {"event":"replay","of":<line>}, and once more a
// little later for the lines a run still stopping wrote after the first pass (`later`).
//
// On only when its directory is a mount point (STORE_DIR, a named volume: Docker fills a new one from the image's
// directory, owner included, and the Dockerfile makes `node` its owner) or when PAGE2AI_LOG_STORE names a directory
// (the tests). With no mount the store is off and the server prints exactly the lines it printed before. A write that
// fails turns the store off for the rest of the run, never the server.
import { randomBytes } from 'node:crypto';
import { accessSync, appendFileSync, constants, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { isIP } from 'node:net';
import { join, posix, resolve } from 'node:path';

export const STORE_DIR = '/app/log-store';
/** The store keeps at most this many days, today included, and at most MAX_BYTES, the oldest day going first
 * (privacy.html says both). One replay of it stays far below the 10,000 lines one read of the host's log returns. */
export const KEEP_DAYS = 30;
export const MAX_BYTES = 1024 * 1024;
/** One day's file stops taking lines at this size, so that one bad day cannot push the others out. */
export const DAY_MAX_BYTES = MAX_BYTES / 4;
const DAY_MS = 86_400_000;
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
/** What the store keeps of a request line with a note: never `c` (the client tag), `ua` or `wait`. */
const NOTE_FIELDS = ['t', 'm', 'p', 's', 'ms', 'note', 'scope', 'pf', 'rpc', 'host', 'err'] as const;

export type Line = Record<string, unknown>;
export interface StoreInfo {
  state: 'on' | 'off';
  why?: string;
  dir?: string;
  files?: number;
  bytes?: number;
  replay?: number;
  /** The directory's owner and mode, and the server's own user: why a store is not writable. */
  owner?: number;
  mode?: string;
  user?: number;
}
export interface LogStore {
  readonly info: StoreInfo;
  /** Writes what the store keeps of `line` and returns the id the printed line takes; undefined when it keeps nothing. */
  keep(line: Line): string | undefined;
  /** The lines kept when the store opened, oldest first. */
  replay(): Line[];
  /** The lines other runs kept since the store opened (each returned once), oldest first. */
  later(): Line[];
  /** Applies retention and the byte cap now (also run once an hour). */
  maintain(): void;
}

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const codeOf = (e: unknown): string => (e as NodeJS.ErrnoException)?.code ?? (e instanceof Error ? e.name : 'error');
/** An address literal is no host name: the operator's copy skips such sites, and the store keeps none. */
const isAddress = (host: unknown): boolean => typeof host === 'string' && isIP(host.replace(/^\[|\]$/g, '')) !== 0;

/** Whether `dir` is a mount point of this process (field 5 of /proc/self/mountinfo, octal escapes undone). */
export function isMountPoint(dir: string, mountinfo = '/proc/self/mountinfo'): boolean {
  let text: string;
  try {
    text = readFileSync(mountinfo, 'utf8');
  } catch {
    return false; // not Linux, or no /proc: no mount this test can see
  }
  const want = posix.resolve(dir); // mountinfo's paths are POSIX paths, on any machine that runs this test
  return text.split('\n').some((l) => {
    const at = l.split(' ')[4];
    return at !== undefined && at.replace(/\\([0-7]{3})/g, (_m, o: string) => String.fromCharCode(parseInt(o, 8))) === want;
  });
}

/** What the store keeps of a line: a "not-read" line whole (it holds host names only), a request line with a note
 * reduced to NOTE_FIELDS; nothing of any other line, nor of a line whose site or host is an address literal. */
export function storable(line: Line): Line | null {
  if (line.event === 'not-read') return isAddress(line.site) ? null : line;
  if (typeof line.note !== 'string' || typeof line.m !== 'string' || typeof line.p !== 'string') return null;
  const kept: Line = {};
  for (const k of NOTE_FIELDS) if (line[k] !== undefined) kept[k] = line[k];
  if (isAddress(kept.host)) delete kept.host;
  return kept;
}

const off = (why: string, extra: Partial<StoreInfo> = {}): LogStore => ({
  info: { state: 'off', why, ...extra },
  keep: () => undefined,
  replay: () => [],
  later: () => [],
  maintain: () => {},
});

/**
 * Opens the store named by the environment: PAGE2AI_LOG_STORE (a directory; `off` turns it off), else STORE_DIR when it
 * is a mount point. `note` hears, once per cause and day, why a line was not kept (a full day, a failed write).
 */
export function openLogStore(env: NodeJS.ProcessEnv, note: (why: string) => void, now: () => number = Date.now): LogStore {
  const named = env.PAGE2AI_LOG_STORE?.trim();
  if (named === 'off') return off('PAGE2AI_LOG_STORE=off');
  const dir = resolve(named || STORE_DIR);
  if (!named && !isMountPoint(dir)) return off('not-mounted');
  const user = process.getuid?.();
  let owner: number | undefined;
  let mode: string | undefined;
  try {
    const st = statSync(dir);
    owner = st.uid;
    mode = (st.mode & 0o777).toString(8);
    if (!st.isDirectory()) throw Object.assign(new Error('not a directory'), { code: 'ENOTDIR' });
    accessSync(dir, constants.R_OK | constants.W_OK | constants.X_OK);
  } catch (e) {
    return off(`unusable: ${codeOf(e)}`, { dir, owner, mode, user });
  }

  const boot = randomBytes(4).toString('hex');
  let seq = 0;
  let writing = true;
  const sizes = new Map<string, number>(); // this run's view of each day file's size
  const told = new Set<string>();
  const tell = (why: string): void => {
    const key = `${why} ${dayOf(now())}`;
    if (!told.has(key)) {
      told.add(key);
      note(why);
    }
  };
  const files = (): string[] => {
    try {
      return readdirSync(dir).filter((f) => DAY_FILE.test(f)).sort();
    } catch {
      return [];
    }
  };
  // Deletes the days past KEEP_DAYS, then the oldest days while the store holds more than MAX_BYTES (never `today`).
  const prune = (today: string): void => {
    const first = dayOf(Date.parse(`${today}T00:00:00Z`) - (KEEP_DAYS - 1) * DAY_MS);
    sizes.clear();
    for (const f of files()) {
      try {
        sizes.set(f, statSync(join(dir, f)).size);
      } catch {
        // another run deleted it
      }
    }
    let total = [...sizes.values()].reduce((a, b) => a + b, 0);
    for (const [f, size] of [...sizes]) {
      const day = f.slice(0, 10);
      if (day >= first && (total <= MAX_BYTES || day === today)) continue;
      try {
        unlinkSync(join(dir, f));
      } catch {
        // gone already
      }
      sizes.delete(f);
      total -= size;
    }
  };
  const read = (): Line[] => {
    const out: Line[] = [];
    for (const f of files()) {
      let text = '';
      try {
        text = readFileSync(join(dir, f), 'utf8');
      } catch {
        continue;
      }
      for (const l of text.split('\n')) {
        if (!l) continue;
        try {
          const v: unknown = JSON.parse(l);
          if (v && typeof v === 'object' && !Array.isArray(v)) out.push(v as Line);
        } catch {
          // a line a crash cut short
        }
      }
    }
    return out;
  };

  prune(dayOf(now()));
  const kept = read();
  const printed = new Set(kept.map((l) => l.id).filter((id): id is string => typeof id === 'string'));
  const info: StoreInfo = {
    state: 'on', dir, files: sizes.size, bytes: [...sizes.values()].reduce((a, b) => a + b, 0), replay: kept.length,
    owner, mode, user,
  };

  // The limits hold on a quiet server too: retention also runs once an hour, not only when a line is kept.
  setInterval(() => {
    if (writing) prune(dayOf(now()));
  }, 3_600_000).unref();

  return {
    info,
    keep(line) {
      if (!writing) return undefined;
      const copy = storable(line);
      if (!copy) return undefined;
      const day = typeof line.t === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(line.t) ? line.t.slice(0, 10) : dayOf(now());
      const file = `${day}.jsonl`;
      if (!sizes.has(file)) prune(day);
      const id = `${boot}-${++seq}`;
      // A newline FIRST: a line a crash cut short (no newline at its end) cannot swallow the next one.
      const text = '\n' + JSON.stringify({ ...copy, id });
      // The size on disk, not this run's view: a run that overlaps this one writes to the same file. Between this
      // read and the append another run can still add one line, so a day may pass its cap by a line per such run.
      let size = 0;
      try {
        size = statSync(join(dir, file)).size;
      } catch {
        // not written yet today
      }
      const bytes = Buffer.byteLength(text);
      if (size + bytes > DAY_MAX_BYTES) {
        tell('day-full');
        return undefined;
      }
      try {
        appendFileSync(join(dir, file), text, { mode: 0o600 });
      } catch (e) {
        writing = false;
        note(`write-failed: ${codeOf(e)}`);
        return undefined;
      }
      sizes.set(file, size + bytes);
      // The store's cap holds after the append too: the oldest days go (never this one).
      if ([...sizes.values()].reduce((a, b) => a + b, 0) > MAX_BYTES) prune(day);
      return id;
    },
    maintain: () => {
      if (writing) prune(dayOf(now()));
    },
    replay: () => kept,
    later() {
      const fresh = read().filter((l) => typeof l.id === 'string' && !printed.has(l.id) && !l.id.startsWith(`${boot}-`));
      for (const l of fresh) printed.add(l.id as string);
      return fresh;
    },
  };
}
