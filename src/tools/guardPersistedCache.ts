/**
 * `guardPersistedCache` — validate a persisted Apollo cache *before* it is
 * restored, so a corrupt snapshot cannot survive an app restart.
 *
 * A persisted cache (`apollo3-cache-persist` + AsyncStorage) is sticky: a
 * dangling `__ref` written last session is rehydrated next session. On a
 * single or nested entity field that reads back as an empty object (measured on
 * Apollo 3.14.1; a dangling ref inside a list is filtered by Apollo itself). This runs the same deterministic analyzer on the stored JSON
 * and either heals it (prune dangling refs), purges it, or only reports.
 *
 * `guardPersistedCache` is synchronous and does not throw on bad input: a value
 * it cannot analyze is reported as `unreadable`. `createGuardedStorage` adapts it to the
 * `{ getItem, setItem, removeItem }` shape persistors accept, without importing
 * `apollo3-cache-persist` (no new dependency).
 */
import { inspectDanglingRefs } from './inspectDanglingRefs.js';
import type { Finding } from '../schemas/tools.js';

export type GuardMode = 'heal' | 'purge' | 'report';
export type GuardAction = 'ok' | 'healed' | 'purged' | 'reported' | 'unreadable';

export interface GuardPersistedCacheOptions {
  /** heal = prune dangling refs (default); purge = drop the whole cache on any finding; report = never change it. */
  mode?: GuardMode;
}

export interface GuardPersistedCacheResult {
  action: GuardAction;
  /** Findings on the snapshot as stored, before any repair. */
  findings: Finding[];
  /** What to restore. `null` means "start with an empty cache". */
  snapshot: Record<string, unknown> | null;
  /**
   * Set only by `createGuardedStorage`, after it tried to write the repair back
   * (heal) or delete the key (purge / unreadable). `false` means storage still
   * holds the original value and the guard will run again on the next read.
   * `undefined` when nothing was written (`ok`, `reported`, or `report` mode).
   */
  persisted?: boolean;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Own-property write. `out[k] = v` with k === '__proto__' would set the prototype instead of a key. */
function setOwn(target: Obj, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Remove every `__ref` that no longer resolves. Returns the cleaned value, or `undefined` to drop it. */
function prune(value: unknown, has: (key: string) => boolean): unknown {
  if (Array.isArray(value)) {
    return value.map((v) => prune(v, has)).filter((v) => v !== undefined);
  }
  if (isObj(value)) {
    if (typeof value.__ref === 'string') return has(value.__ref) ? value : undefined;
    const out: Obj = {};
    for (const [k, v] of Object.entries(value)) {
      const cleaned = prune(v, has);
      if (cleaned !== undefined) setOwn(out, k, cleaned);
    }
    return out;
  }
  return value;
}

export function guardPersistedCache(
  raw: unknown,
  options: GuardPersistedCacheOptions = {},
): GuardPersistedCacheResult {
  const mode = options.mode ?? 'heal';
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { action: 'unreadable', findings: [], snapshot: null };
    }
  }
  if (!isObj(parsed)) {
    return { action: 'unreadable', findings: [], snapshot: null };
  }

  // The analyzer's schema rejects a store with any non-record top-level value
  // (a truncated or foreign write). That is corruption too, so it is
  // "unreadable", never a throw out of a storage read.
  let findings: Finding[];
  try {
    findings = inspectDanglingRefs({ cache: parsed }).findings;
  } catch {
    return { action: 'unreadable', findings: [], snapshot: null };
  }
  // A top-level entry that is itself a bare dangling `{ __ref }` is not an
  // entity; drop it, and treat its key as gone so nothing else points at it.
  // (The analyzer walks an entity's fields, not the entity itself, so it never
  // reports this shape; it is detected here.)
  // hasOwn, not `in`: a ref named "constructor" must not resolve to Object.prototype.
  // `__proto__` is never own: the analyzer's schema strips that key, so
  // treating it as present here would never converge with the analyzer.
  const own = (k: string) => k !== '__proto__' && Object.prototype.hasOwnProperty.call(parsed, k);
  // Repeat until stable: dropping one bare ref can leave another bare ref
  // (pointing at it) dangling. Terminates because `dropped` only grows.
  const dropped = new Set<string>();
  const alive = (k: string) => own(k) && !dropped.has(k);
  for (let changed = true; changed; ) {
    changed = false;
    for (const [key, entity] of Object.entries(parsed)) {
      if (key === '__META' || dropped.has(key)) continue;
      if (isObj(entity) && typeof entity.__ref === 'string' && !alive(entity.__ref)) {
        dropped.add(key);
        changed = true;
      }
    }
  }
  const dangling = dropped.size > 0 || findings.some((f) => f.kind === 'ORPHANED_REF');
  if (!dangling) return { action: 'ok', findings, snapshot: parsed };
  if (mode === 'report') return { action: 'reported', findings, snapshot: parsed };
  if (mode === 'purge') return { action: 'purged', findings, snapshot: null };

  const healed: Obj = {};
  for (const [key, entity] of Object.entries(parsed)) {
    if (dropped.has(key)) continue;
    const kept = key === '__META' ? entity : prune(entity, alive);
    if (kept !== undefined) setOwn(healed, key, kept); // never write an `undefined` entry
  }
  return { action: 'healed', findings, snapshot: healed };
}

/** Minimal storage shape: any `{ getItem, setItem, removeItem }`. Loose on purpose; `createGuardedStorage` returns the same type it was given. */
export interface PersistStorage {
  getItem(key: string): any;
  setItem(key: string, value: any): any;
  removeItem(key: string): any;
}

export interface GuardedStorageOptions extends GuardPersistedCacheOptions {
  /** Only this key is guarded. Default `apollo-cache-persist`, the library's default. */
  key?: string;
  /** Called every time a guarded read happens, so the app can log or report. */
  onResult?: (result: GuardPersistedCacheResult) => void;
}

/**
 * Wrap a storage so reads of the cache key are validated (and healed or purged) first.
 *
 * `getItem` is async, so use it with `persistCache` / `CachePersistor`, NOT
 * `persistCacheSync` (which reads synchronously and would be handed a Promise).
 * A failing `setItem`, `removeItem` or `onResult` never makes `getItem` reject:
 * the repair is optional, and a logger must not be able to brick app startup.
 */
export function createGuardedStorage<S extends PersistStorage>(storage: S, options: GuardedStorageOptions = {}): S {
  const key = options.key ?? 'apollo-cache-persist';
  const overrides = {
    async getItem(k: string) {
      const stored = await storage.getItem(k);
      if (k !== key || stored == null) return stored;
      const result = guardPersistedCache(stored, options);
      const notify = () => {
        try {
          options.onResult?.(result);
        } catch {
          // a throwing logger must not break restore
        }
      };
      // Nothing to change, and `report` never changes storage (even for an unreadable value).
      if (result.action === 'ok' || result.action === 'reported' || options.mode === 'report') {
        notify();
        return stored;
      }
      if (result.snapshot === null) {
        try {
          await storage.removeItem(k);
          result.persisted = true;
        } catch {
          result.persisted = false; // still restore nothing rather than the corrupt value
        }
        notify();
        return null;
      }
      const repaired = typeof stored === 'string' ? JSON.stringify(result.snapshot) : result.snapshot;
      try {
        // Write the repair back so the next cold start does not re-heal.
        await storage.setItem(k, repaired);
        result.persisted = true;
      } catch {
        result.persisted = false; // e.g. quota exceeded: the in-memory repair still applies this session
      }
      notify();
      return repaired;
    },
    setItem: (k: string, v: unknown) => storage.setItem(k, v),
    removeItem: (k: string) => storage.removeItem(k),
  };
  // Proxy, not Object.create: every other member is forwarded to the ORIGINAL
  // instance (functions bound to it), so wrappers with #private fields or
  // methods that mutate `this` keep working. Those forwarded methods do not
  // go through the guard (e.g. a wrapper's own multiGet calling this.getItem).
  // The Proxy target is an empty object, not `storage`: a frozen storage has
  // non-configurable props, and a `get` that returns something else for them
  // would violate a Proxy invariant and throw on startup.
  return new Proxy({} as S, {
    get(_t, prop) {
      if (Object.prototype.hasOwnProperty.call(overrides, prop)) return overrides[prop as keyof typeof overrides];
      const value = Reflect.get(storage, prop, storage);
      return typeof value === 'function' ? value.bind(storage) : value;
    },
    // Writes, deletes and introspection reach the real storage. The target
    // stays `{}`, so a frozen storage cannot trip a Proxy invariant.
    set: (_t, prop, value) => Reflect.set(storage, prop, value, storage),
    deleteProperty: (_t, prop) => Reflect.deleteProperty(storage, prop),
    has: (_t, prop) => Object.prototype.hasOwnProperty.call(overrides, prop) || Reflect.has(storage, prop),
    getPrototypeOf: () => Object.getPrototypeOf(storage),
  });
}
