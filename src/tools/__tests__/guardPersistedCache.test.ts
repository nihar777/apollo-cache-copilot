import { describe, it, expect } from 'vitest';
import { guardPersistedCache, createGuardedStorage } from '../guardPersistedCache.js';
import { inspectDanglingRefs } from '../inspectDanglingRefs.js';

const corrupt = () => ({
  ROOT_QUERY: { __typename: 'Query', feed: [{ __ref: 'Post:1' }, { __ref: 'Post:9' }], me: { __ref: 'User:99' } },
  'Post:1': { __typename: 'Post', id: '1' },
});

describe('guardPersistedCache', () => {
  it('passes a clean cache through untouched', () => {
    const clean = { ROOT_QUERY: { __typename: 'Query', p: { __ref: 'Post:1' } }, 'Post:1': { __typename: 'Post', id: '1' } };
    const r = guardPersistedCache(JSON.stringify(clean));
    expect(r.action).toBe('ok');
    expect(r.snapshot).toEqual(clean);
  });

  it('heal mode prunes dangling refs and the result re-inspects clean', () => {
    const r = guardPersistedCache(JSON.stringify(corrupt()));
    expect(r.action).toBe('healed');
    expect(r.findings.some((f) => f.kind === 'ORPHANED_REF')).toBe(true);
    const root = (r.snapshot as any).ROOT_QUERY;
    expect(root.feed).toEqual([{ __ref: 'Post:1' }]);
    expect('me' in root).toBe(false);
    const after = inspectDanglingRefs({ cache: r.snapshot });
    expect(after.stats.danglingCount).toBe(0);
  });

  it('purge mode returns null on any dangling ref', () => {
    const r = guardPersistedCache(corrupt(), { mode: 'purge' });
    expect(r.action).toBe('purged');
    expect(r.snapshot).toBeNull();
  });

  it('report mode never changes the snapshot', () => {
    const c = corrupt();
    const r = guardPersistedCache(c, { mode: 'report' });
    expect(r.action).toBe('reported');
    expect(r.snapshot).toEqual(c);
  });

  it('treats unparseable JSON and non-objects as unreadable', () => {
    expect(guardPersistedCache('{not json').action).toBe('unreadable');
    expect(guardPersistedCache('[1,2]').snapshot).toBeNull();
  });

  it('does not throw on a structurally corrupt store (non-record top-level value)', () => {
    const bad = JSON.stringify({ ROOT_QUERY: { __typename: 'Query' }, truncatedJunk: 'oops', version: 3 });
    const r = guardPersistedCache(bad);
    expect(r.action).toBe('unreadable');
    expect(r.snapshot).toBeNull();
  });

  it('a ref named like an Object.prototype key is detected and pruned on its own', () => {
    const c = { ROOT_QUERY: { __typename: 'Query', a: { __ref: 'constructor' } } };
    const r = guardPersistedCache(c);
    expect(r.findings.some((f) => f.kind === 'ORPHANED_REF')).toBe(true);
    expect(r.action).toBe('healed');
    expect((r.snapshot as any).ROOT_QUERY).toEqual({ __typename: 'Query' });
  });

  it('a stored __proto__ key stays an own key and never becomes a prototype', () => {
    const raw =
      '{"ROOT_QUERY":{"__typename":"Query","feed":[{"__ref":"Post:9"}]},' +
      '"Post:1":{"__typename":"Post","__proto__":{"polluted":1},"id":"1"}}';
    const snap = guardPersistedCache(raw).snapshot as any;
    const post = snap['Post:1'];
    expect(Object.prototype.hasOwnProperty.call(post, '__proto__')).toBe(true);
    expect(post.polluted).toBeUndefined();
    expect(Object.getPrototypeOf(post)).toBe(Object.prototype);
  });

  it('preserves __META and does not prune it', () => {
    const c = { ...corrupt(), __META: { extraRootIds: ['Post:1'] } };
    const r = guardPersistedCache(c);
    expect((r.snapshot as any).__META).toEqual({ extraRootIds: ['Post:1'] });
  });
});

describe('createGuardedStorage', () => {
  const memory = (init: Record<string, unknown>) => {
    const data = { ...init };
    return {
      data,
      getItem: async (k: string) => data[k] ?? null,
      setItem: async (k: string, v: unknown) => void (data[k] = v),
      removeItem: async (k: string) => void delete data[k],
    };
  };

  it('heals the persisted key on read and keeps the string format', async () => {
    const s = memory({ 'apollo-cache-persist': JSON.stringify(corrupt()), other: 'x' });
    const seen: string[] = [];
    const g = createGuardedStorage(s, { onResult: (r) => seen.push(r.action) });
    const out = (await g.getItem('apollo-cache-persist')) as string;
    expect(typeof out).toBe('string');
    expect(JSON.parse(out).ROOT_QUERY.feed).toEqual([{ __ref: 'Post:1' }]);
    expect(await g.getItem('other')).toBe('x');
    expect(seen).toEqual(['healed']);
  });

  it('report mode never deletes or rewrites storage, even for unreadable values', async () => {
    for (const bad of ['{not json', JSON.stringify({ ROOT_QUERY: {}, junk: 'x' }), JSON.stringify(corrupt())]) {
      const s = memory({ 'apollo-cache-persist': bad });
      const g = createGuardedStorage(s, { mode: 'report' });
      expect(await g.getItem('apollo-cache-persist')).toBe(bad);
      expect(s.data['apollo-cache-persist']).toBe(bad);
    }
  });

  it('heal writes the repaired snapshot back to storage', async () => {
    const s = memory({ 'apollo-cache-persist': JSON.stringify(corrupt()) });
    const g = createGuardedStorage(s);
    await g.getItem('apollo-cache-persist');
    expect(JSON.parse(s.data['apollo-cache-persist'] as string).ROOT_QUERY.feed).toEqual([{ __ref: 'Post:1' }]);
  });

  it('keeps object values as objects when the persistor uses serialize:false', async () => {
    const s = memory({ 'apollo-cache-persist': corrupt() });
    const out = (await createGuardedStorage(s).getItem('apollo-cache-persist')) as any;
    expect(typeof out).toBe('object');
    expect(out.ROOT_QUERY.feed).toEqual([{ __ref: 'Post:1' }]);
  });

  it('heal removes an unreadable value instead of throwing', async () => {
    const s = memory({ 'apollo-cache-persist': '{not json' });
    expect(await createGuardedStorage(s).getItem('apollo-cache-persist')).toBeNull();
    expect('apollo-cache-persist' in s.data).toBe(false);
  });

  it('a failing setItem during heal does not reject getItem; onResult sees persisted:false', async () => {
    const s = { ...memory({ 'apollo-cache-persist': JSON.stringify(corrupt()) }), setItem: async () => { throw new Error('quota'); } };
    const seen: Array<boolean | undefined> = [];
    const out = (await createGuardedStorage(s, { onResult: (r) => seen.push(r.persisted) }).getItem('apollo-cache-persist')) as string;
    expect(JSON.parse(out).ROOT_QUERY.feed).toEqual([{ __ref: 'Post:1' }]);
    expect(seen).toEqual([false]);
  });

  it('onResult sees persisted:true after a successful heal write-back, then ok on the next read', async () => {
    const s = memory({ 'apollo-cache-persist': JSON.stringify(corrupt()) });
    const seen: Array<[string, boolean | undefined]> = [];
    const g = createGuardedStorage(s, { onResult: (r) => seen.push([r.action, r.persisted]) });
    await g.getItem('apollo-cache-persist');
    await g.getItem('apollo-cache-persist');
    expect(seen).toEqual([['healed', true], ['ok', undefined]]);
  });

  it('a failing removeItem during purge does not reject getItem', async () => {
    const s = { ...memory({ 'apollo-cache-persist': JSON.stringify(corrupt()) }), removeItem: async () => { throw new Error('rm'); } };
    expect(await createGuardedStorage(s, { mode: 'purge' }).getItem('apollo-cache-persist')).toBeNull();
  });

  it('a throwing onResult does not reject getItem', async () => {
    const s = memory({ 'apollo-cache-persist': JSON.stringify(corrupt()) });
    const g = createGuardedStorage(s, { onResult: () => { throw new Error('logger down'); } });
    await expect(g.getItem('apollo-cache-persist')).resolves.toBeTypeOf('string');
  });

  it('heal of a top-level bare dangling ref yields a snapshot the analyzer can re-read, stable on the second read', async () => {
    const bad = {
      ROOT_QUERY: { __typename: 'Query', a: { __ref: 'Post:1' }, b: { __ref: 'Ghost:1' } },
      'Post:1': { __ref: 'Ghost:9' },
    };
    const r = guardPersistedCache(bad);
    expect(r.action).toBe('healed');
    expect(() => inspectDanglingRefs({ cache: r.snapshot })).not.toThrow();
    expect(inspectDanglingRefs({ cache: r.snapshot }).stats.danglingCount).toBe(0);
    expect('Post:1' in (r.snapshot as any)).toBe(false);

    const s = memory({ 'apollo-cache-persist': bad });
    const seen: string[] = [];
    const g = createGuardedStorage(s, { onResult: (x) => seen.push(x.action) });
    await g.getItem('apollo-cache-persist');
    const second = await g.getItem('apollo-cache-persist');
    expect(second).not.toBeNull();
    expect(seen).toEqual(['healed', 'ok']);
  });

  it('heal handles chained bare refs (A->missing, D->A) with no undefined entry and is stable', async () => {
    const bad = {
      ROOT_QUERY: { __typename: 'Query', d: { __ref: 'D:1' }, gone: { __ref: 'Missing:1' } },
      'A:1': { __ref: 'B:1' },
      'D:1': { __ref: 'A:1' },
    };
    const r = guardPersistedCache(bad);
    const snap = r.snapshot as Record<string, unknown>;
    expect(Object.values(snap).some((v) => v === undefined)).toBe(false);
    expect(Object.keys(snap)).toEqual(['ROOT_QUERY']);
    expect(inspectDanglingRefs({ cache: snap }).stats.danglingCount).toBe(0);

    const s = memory({ 'apollo-cache-persist': bad });
    const seen: string[] = [];
    const g = createGuardedStorage(s, { onResult: (x) => seen.push(x.action) });
    await g.getItem('apollo-cache-persist');
    expect(await g.getItem('apollo-cache-persist')).not.toBeNull();
    expect(seen).toEqual(['healed', 'ok']);
  });

  it('does not drop a live cycle of bare refs', () => {
    const c = {
      ROOT_QUERY: { __typename: 'Query', a: { __ref: 'A:1' }, gone: { __ref: 'Missing:1' } },
      'A:1': { __ref: 'B:1' },
      'B:1': { __ref: 'A:1' },
    };
    const snap = guardPersistedCache(c).snapshot as Record<string, unknown>;
    expect(Object.keys(snap).sort()).toEqual(['A:1', 'B:1', 'ROOT_QUERY']);
  });

  it('forwards property writes, deletes and `in` to the real storage', () => {
    const real: any = { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} };
    const g: any = createGuardedStorage(real);
    g.flag = 7;
    expect(real.flag).toBe(7);
    expect(g.flag).toBe(7);
    expect('flag' in g).toBe(true);
    expect('getItem' in g).toBe(true);
    delete g.flag;
    expect('flag' in real).toBe(false);
  });

  it('a lone bare dangling top-level entry is healed, not reported ok', () => {
    const bad = { ROOT_QUERY: { __typename: 'Query' }, 'Post:1': { __ref: 'Gone:1' } };
    const r = guardPersistedCache(bad);
    expect(r.action).toBe('healed');
    expect(Object.keys(r.snapshot as object)).toEqual(['ROOT_QUERY']);
    expect(guardPersistedCache(r.snapshot).action).toBe('ok');
  });

  it('a ref named __proto__ converges: healed once, then ok', () => {
    const raw = '{"ROOT_QUERY":{"__typename":"Query","a":{"__ref":"__proto__"}}}';
    const first = guardPersistedCache(raw);
    expect(first.action).toBe('healed');
    expect(guardPersistedCache(first.snapshot).action).toBe('ok');
  });

  it('works with a frozen plain-object storage', async () => {
    const data: Record<string, string> = { x: '1' };
    const s = Object.freeze({
      getItem: async (k: string) => data[k] ?? null,
      setItem: async (k: string, v: string) => void (data[k] = v),
      removeItem: async (k: string) => void delete data[k],
    });
    const g = createGuardedStorage(s);
    expect(await g.getItem('x')).toBe('1');
  });

  it('keeps wrapper members working, including #private fields and mutating methods', async () => {
    class Priv {
      #store: Record<string, string> = { a: '1' };
      async getItem(k: string) { return this.#store[k] ?? null; }
      async setItem(k: string, v: string) { this.#store[k] = v; }
      async removeItem(k: string) { delete this.#store[k]; }
      async getAllKeys() { return Object.keys(this.#store); }
      async multiSet(pairs: Array<[string, string]>) { for (const [k, v] of pairs) this.#store[k] = v; }
    }
    const g = createGuardedStorage(new Priv());
    await g.multiSet([['b', '2']]);
    expect(await g.getAllKeys()).toEqual(['a', 'b']);
    expect(await g.getItem('b')).toBe('2');
  });

  it('keeps other members of a wrapper class instance working', async () => {
    class Wrapper {
      data: Record<string, string> = { a: '1' };
      async getItem(k: string) { return this.data[k] ?? null; }
      async setItem(k: string, v: string) { this.data[k] = v; }
      async removeItem(k: string) { delete this.data[k]; }
      async getAllKeys() { return Object.keys(this.data); }
    }
    const g = createGuardedStorage(new Wrapper());
    expect(await g.getAllKeys()).toEqual(['a']);
    expect(await g.getItem('a')).toBe('1');
  });

  it('returns the same type it was given (assignable to a narrower storage type)', () => {
    const s = memory({});
    const g: typeof s = createGuardedStorage(s);
    expect(typeof g.getItem).toBe('function');
  });

  it('purge removes the stored key and returns null', async () => {
    const s = memory({ 'apollo-cache-persist': JSON.stringify(corrupt()) });
    const g = createGuardedStorage(s, { mode: 'purge' });
    expect(await g.getItem('apollo-cache-persist')).toBeNull();
    expect('apollo-cache-persist' in s.data).toBe(false);
  });
});
