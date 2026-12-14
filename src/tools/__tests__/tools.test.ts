/**
 * Tool contract tests.
 *
 * The point of this file is the input boundary: every tool must run its
 * argument object through Zod before doing anything, so a malformed MCP payload
 * fails with a readable path instead of a mystery throw inside a cache walk.
 * Behavioural coverage here is deliberately thin — just enough to prove the
 * parsed args reach the implementation.
 */

import { InMemoryCache } from '@apollo/client/cache/index.js';
import { gql } from '@apollo/client/core/index.js';
import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import {
  fixtures,
  identityRiskField,
  orphanedPointer,
  type ExpectedFinding,
} from '../../__mocks__/sampleCacheState.js';
import {
  CompareQueryToCacheInputSchema,
  FieldPatchSchema,
  InspectDanglingRefsInputSchema,
  PatchCacheInputSchema,
  PatchOperationSchema,
} from '../../schemas/tools.js';
import { inspectDanglingRefs } from '../inspectDanglingRefs.js';
import { compareQueryToCache, toMissingEntries } from '../compareQueryToCache.js';
import { patchCache } from '../patchCache.js';

/** Minimal cache that satisfies NormalizedCacheSchema. */
const MINIMAL_CACHE = { ROOT_QUERY: { __typename: 'Query' } };

/** Drop `message` so fixtures don't have to duplicate prose. */
function comparable(findings: { kind: string; path: string; danglingRef?: string }[]) {
  return findings.map(({ kind, path, danglingRef }) =>
    danglingRef === undefined ? { kind, path } : { kind, path, danglingRef },
  );
}

function normalizeExpected(expected: ExpectedFinding[]) {
  return comparable(expected);
}

/** The first issue's path, or a marker that reads better than `undefined`. */
function firstIssuePath(fn: () => unknown): (string | number | symbol)[] {
  try {
    fn();
  } catch (err) {
    if (err instanceof ZodError) return err.issues[0].path;
    throw err;
  }
  throw new Error('expected a ZodError, but nothing was thrown');
}

// ---------------------------------------------------------------------------
// InspectDanglingRefsInputSchema
// ---------------------------------------------------------------------------

describe('InspectDanglingRefsInputSchema', () => {
  it('applies defaults to a minimal input', () => {
    const args = InspectDanglingRefsInputSchema.parse({ cache: MINIMAL_CACHE });

    expect(args.includeUnreachable).toBe(true);
    expect(args.includeNormalizationGaps).toBe(true);
    expect(args.includeIdentityRisk).toBe(false);
    expect(args.rootIds).toBeUndefined();
    expect(args.identityFieldNames).toBeUndefined();
  });

  it('keeps explicit values over defaults', () => {
    const args = InspectDanglingRefsInputSchema.parse({
      cache: MINIMAL_CACHE,
      rootIds: ['ROOT_QUERY'],
      includeUnreachable: false,
      includeNormalizationGaps: false,
      includeIdentityRisk: false,
      identityFieldNames: ['whoami'],
    });

    expect(args).toEqual({
      cache: MINIMAL_CACHE,
      rootIds: ['ROOT_QUERY'],
      includeUnreachable: false,
      includeNormalizationGaps: false,
      includeIdentityRisk: false,
      identityFieldNames: ['whoami'],
    });
  });

  it('rejects a missing cache', () => {
    expect(firstIssuePath(() => InspectDanglingRefsInputSchema.parse({}))).toEqual(['cache']);
  });

  it('rejects a non-object cache', () => {
    expect(
      firstIssuePath(() => InspectDanglingRefsInputSchema.parse({ cache: 'ROOT_QUERY' })),
    ).toEqual(['cache']);
  });

  it('rejects a cache whose entries are not store objects', () => {
    expect(
      firstIssuePath(() => InspectDanglingRefsInputSchema.parse({ cache: { 'User:1': 42 } })),
    ).toEqual(['cache', 'User:1']);
  });

  it('rejects a non-boolean flag', () => {
    expect(
      firstIssuePath(() =>
        InspectDanglingRefsInputSchema.parse({ cache: MINIMAL_CACHE, includeUnreachable: 'yes' }),
      ),
    ).toEqual(['includeUnreachable']);
  });
});

// ---------------------------------------------------------------------------
// CompareQueryToCacheInputSchema
// ---------------------------------------------------------------------------

describe('CompareQueryToCacheInputSchema', () => {
  it('applies defaults to a minimal input', () => {
    const args = CompareQueryToCacheInputSchema.parse({
      cache: MINIMAL_CACHE,
      query: '{ user { id } }',
    });

    expect(args.variables).toEqual({});
    expect(args.rootId).toBe('ROOT_QUERY');
    expect(args.returnPartialData).toBe(true);
  });

  it('keeps explicit values over defaults', () => {
    const args = CompareQueryToCacheInputSchema.parse({
      cache: MINIMAL_CACHE,
      query: '{ user { id } }',
      variables: { id: '2' },
      rootId: 'User:2',
      returnPartialData: false,
    });

    expect(args.variables).toEqual({ id: '2' });
    expect(args.rootId).toBe('User:2');
    expect(args.returnPartialData).toBe(false);
  });

  it('rejects an empty query string', () => {
    expect(
      firstIssuePath(() =>
        CompareQueryToCacheInputSchema.parse({ cache: MINIMAL_CACHE, query: '' }),
      ),
    ).toEqual(['query']);
  });

  it('rejects a missing query', () => {
    expect(
      firstIssuePath(() => CompareQueryToCacheInputSchema.parse({ cache: MINIMAL_CACHE })),
    ).toEqual(['query']);
  });

  it('rejects a non-object cache', () => {
    expect(
      firstIssuePath(() =>
        CompareQueryToCacheInputSchema.parse({ cache: null, query: '{ user { id } }' }),
      ),
    ).toEqual(['cache']);
  });
});

// ---------------------------------------------------------------------------
// FieldPatchSchema / PatchOperationSchema
// ---------------------------------------------------------------------------

describe('FieldPatchSchema', () => {
  it('accepts DELETE', () => {
    expect(FieldPatchSchema.parse({ action: 'DELETE' })).toEqual({ action: 'DELETE' });
  });

  it('accepts INVALIDATE', () => {
    expect(FieldPatchSchema.parse({ action: 'INVALIDATE' })).toEqual({ action: 'INVALIDATE' });
  });

  it('accepts SET with a value', () => {
    expect(FieldPatchSchema.parse({ action: 'SET', value: [1, 'two', null] })).toEqual({
      action: 'SET',
      value: [1, 'two', null],
    });
  });

  it('accepts PRUNE_DANGLING_REFS', () => {
    expect(FieldPatchSchema.parse({ action: 'PRUNE_DANGLING_REFS' })).toEqual({
      action: 'PRUNE_DANGLING_REFS',
    });
  });

  it('rejects an unknown action', () => {
    expect(firstIssuePath(() => FieldPatchSchema.parse({ action: 'NUKE' }))).toEqual(['action']);
  });
});

describe('PatchOperationSchema', () => {
  it('defaults a modify op', () => {
    const op = PatchOperationSchema.parse({
      type: 'modify',
      fields: { avatar: { action: 'DELETE' } },
    });

    expect(op).toEqual({
      type: 'modify',
      id: 'ROOT_QUERY',
      fields: { avatar: { action: 'DELETE' } },
      optimistic: false,
      broadcast: true,
    });
  });

  it('defaults an evict op', () => {
    const op = PatchOperationSchema.parse({ type: 'evict', id: 'Post:999' });

    expect(op).toEqual({ type: 'evict', id: 'Post:999', broadcast: true });
  });

  it('rejects an unknown discriminator value', () => {
    expect(firstIssuePath(() => PatchOperationSchema.parse({ type: 'delete', id: 'User:1' }))).toEqual(
      ['type'],
    );
  });

  it('rejects an evict op with no id', () => {
    expect(firstIssuePath(() => PatchOperationSchema.parse({ type: 'evict' }))).toEqual(['id']);
  });
});

// ---------------------------------------------------------------------------
// PatchCacheInputSchema
// ---------------------------------------------------------------------------

describe('PatchCacheInputSchema', () => {
  it('applies defaults to a minimal input', () => {
    const args = PatchCacheInputSchema.parse({
      operations: [{ type: 'evict', id: 'Post:999' }],
    });

    expect(args).toEqual({
      operations: [{ type: 'evict', id: 'Post:999', broadcast: true }],
      gc: false,
      dryRun: false,
      atomic: false,
      approved: false,
    });
  });

  it('rejects a missing operations array', () => {
    expect(firstIssuePath(() => PatchCacheInputSchema.parse({}))).toEqual(['operations']);
  });

  it('rejects an empty operations array', () => {
    expect(firstIssuePath(() => PatchCacheInputSchema.parse({ operations: [] }))).toEqual([
      'operations',
    ]);
  });

  it('reports the offending operation index for a bad nested op', () => {
    expect(
      firstIssuePath(() =>
        PatchCacheInputSchema.parse({ operations: [{ type: 'evict', id: 'Post:1' }, { type: 'evict' }] }),
      ),
    ).toEqual(['operations', 1, 'id']);
  });

  it('reports the offending field for a bad nested field patch', () => {
    expect(
      firstIssuePath(() =>
        PatchCacheInputSchema.parse({
          operations: [{ type: 'modify', id: 'User:2', fields: { avatar: { action: 'NUKE' } } }],
        }),
      ),
    ).toEqual(['operations', 0, 'fields', 'avatar', 'action']);
  });
});

// ---------------------------------------------------------------------------
// inspectDanglingRefs
// ---------------------------------------------------------------------------

describe('inspectDanglingRefs', () => {
  it('throws a ZodError on malformed input', () => {
    expect(() => inspectDanglingRefs({ cache: 'nope' })).toThrow(ZodError);
    expect(() => inspectDanglingRefs(undefined)).toThrow(ZodError);
    expect(() => inspectDanglingRefs({ cache: MINIMAL_CACHE, rootIds: 'ROOT_QUERY' })).toThrow(
      ZodError,
    );
  });

  for (const fixture of fixtures) {
    it(`reports exactly the expected findings for ${fixture.name}`, () => {
      const { findings } = inspectDanglingRefs({ cache: fixture.cache });

      expect(comparable(findings)).toEqual(normalizeExpected(fixture.expectedFindings));
    });
  }

  it('reports a ref named like an Object.prototype key as an ORPHANED_REF', () => {
    const { findings, stats } = inspectDanglingRefs({
      cache: { ROOT_QUERY: { __typename: 'Query', a: { __ref: 'constructor' } } },
    });

    expect(findings.some((f) => f.kind === 'ORPHANED_REF')).toBe(true);
    expect(stats.danglingCount).toBe(1);
  });

  it('counts what it walked', () => {
    const { stats } = inspectDanglingRefs({ cache: orphanedPointer.cache });

    expect(stats.entityCount).toBe(Object.keys(orphanedPointer.cache).length);
    expect(stats.danglingCount).toBe(2);
    expect(stats.unreachableCount).toBe(1);
    expect(stats.identityRiskCount).toBe(0);
  });

  describe('embeddedTypenames', () => {
    // Money is an embedded value object (no id by design); Profile looks the same
    // but is a real defect: its query forgot `id`. The snapshot cannot tell them apart.
    const cache = {
      ROOT_QUERY: { __typename: 'Query', price: { __typename: 'Money', amount: 5 }, profile: { __typename: 'Profile', bio: 'x' } },
    };
    const missingIdPaths = (embeddedTypenames?: string[]) =>
      inspectDanglingRefs({ cache, embeddedTypenames })
        .findings.filter((f) => f.kind === 'MISSING_ID')
        .map((f) => f.path);

    it('reports every id-less inline object when the list is omitted (default unchanged)', () => {
      expect(missingIdPaths()).toEqual(['ROOT_QUERY.price', 'ROOT_QUERY.profile']);
    });

    it('skips MISSING_ID only for the listed typenames', () => {
      expect(missingIdPaths(['Money'])).toEqual(['ROOT_QUERY.profile']);
    });

    it('counts what it skipped and keeps other findings on a listed type', () => {
      const typed = {
        ROOT_QUERY: { __typename: 'Query', price: { __typename: 'Money', amount: 5, owner: { __ref: 'User:9' } } },
      };
      const out = inspectDanglingRefs({ cache: typed, embeddedTypenames: ['Money'] });
      expect(out.stats.embeddedSuppressedCount).toBe(1);
      expect(out.findings.map((f) => f.kind)).toEqual(['ORPHANED_REF']);
    });

    it('is not transitive: a non-listed type nested in a listed one is still checked', () => {
      const nested = {
        ROOT_QUERY: { __typename: 'Query', price: { __typename: 'Money', fmt: { __typename: 'Fmt', text: '$5' } } },
      };
      const paths = inspectDanglingRefs({ cache: nested, embeddedTypenames: ['Money'] }).findings.map((f) => f.path);
      expect(paths).toEqual(['ROOT_QUERY.price.fmt']);
    });

    it('rejects a non-array value', () => {
      expect(() => inspectDanglingRefs({ cache, embeddedTypenames: 'Money' })).toThrow(ZodError);
    });
  });

  describe('embeddedCandidates', () => {
    // Money: id-less everywhere (candidate). Photo: id-less once but has an id elsewhere (not a candidate).
    // Owner: id-less inline, but an entity of the same type exists (not a candidate).
    const cache = {
      ROOT_QUERY: {
        __typename: 'Query',
        a: { __typename: 'Money', amount: 1 },
        b: { __typename: 'Money', amount: 2 },
        c: { __typename: 'PageInfo', hasNext: false },
        d: { __typename: 'Photo', url: 'x' },
        e: { __typename: 'Photo', id: '1', url: 'y' },
        f: { __typename: 'Owner', name: 'z' },
        g: { __ref: 'Owner:1' },
      },
      'Owner:1': { __typename: 'Owner', id: '1' },
    };

    it('lists never-keyed types by count, then name', () => {
      expect(inspectDanglingRefs({ cache }).embeddedCandidates).toEqual([
        { typename: 'Money', count: 2 },
        { typename: 'PageInfo', count: 1 },
      ]);
    });

    it('omits types already listed in embeddedTypenames', () => {
      const out = inspectDanglingRefs({ cache, embeddedTypenames: ['Money'] });
      expect(out.embeddedCandidates).toEqual([{ typename: 'PageInfo', count: 1 }]);
    });

    it('is empty when normalization gaps are off, and never changes the findings', () => {
      expect(inspectDanglingRefs({ cache, includeNormalizationGaps: false }).embeddedCandidates).toEqual([]);
      const kinds = (c: unknown) => inspectDanglingRefs({ cache: c }).findings.map((f) => f.path);
      // Suggestion only: Money is still reported as MISSING_ID until the user lists it.
      expect(kinds(cache)).toContain('ROOT_QUERY.a');
    });

    it('breaks count ties by name', () => {
      const tied = { ROOT_QUERY: { __typename: 'Query', a: { __typename: 'Zed', v: 1 }, b: { __typename: 'Alpha', v: 1 } } };
      expect(inspectDanglingRefs({ cache: tied }).embeddedCandidates.map((c) => c.typename)).toEqual(['Alpha', 'Zed']);
    });

    it('does not suggest an object with no __typename', () => {
      const out = inspectDanglingRefs({ cache: { ROOT_QUERY: { __typename: 'Query', x: { n: 1 } } } });
      expect(out.embeddedCandidates).toEqual([]);
    });
  });

  describe('identity risk', () => {
    it('is off by default', () => {
      const { findings, stats } = inspectDanglingRefs({ cache: identityRiskField.cache });

      expect(findings).toEqual([]);
      expect(stats.identityRiskCount).toBe(0);
    });

    it('flags a ROOT_QUERY field matching the default identity names when opted in', () => {
      const { findings, stats } = inspectDanglingRefs({
        cache: identityRiskField.cache,
        includeIdentityRisk: true,
      });

      expect(comparable(findings)).toEqual(normalizeExpected(identityRiskField.expectedFindings));
      expect(stats.identityRiskCount).toBe(1);
    });

    it('matches only names in a custom identityFieldNames list', () => {
      const stillDefault = inspectDanglingRefs({
        cache: identityRiskField.cache,
        includeIdentityRisk: true,
        identityFieldNames: ['whoami'],
      });
      expect(stillDefault.findings).toEqual([]);

      const custom = inspectDanglingRefs({
        cache: { ROOT_QUERY: { __typename: 'Query', whoami: { __ref: 'User:9' } }, 'User:9': { __typename: 'User', id: '9' } },
        includeIdentityRisk: true,
        identityFieldNames: ['whoami'],
      });
      expect(custom.stats.identityRiskCount).toBe(1);
      expect(custom.findings[0]).toMatchObject({ kind: 'UNSCOPED_IDENTITY_FIELD', path: 'ROOT_QUERY.whoami' });
    });
  });
});

// ---------------------------------------------------------------------------
// inspectDanglingRefs: retained entities (`__META.extraRootIds`)
//
// Snapshots here come from a real `InMemoryCache.extract()`, not hand-written
// JSON: `__META` is Apollo's own bookkeeping key, and its shape is the thing
// under test. Note Apollo auto-retains any non-root entity written with an
// explicit `id` (`writeFragment`), so the genuinely-unreachable entity has to
// be left behind by deleting a pointer instead.
// ---------------------------------------------------------------------------

describe('inspectDanglingRefs with retained entities', () => {
  function realSnapshot() {
    const cache = new InMemoryCache();
    cache.writeQuery({
      query: gql`{ me { __typename id } stale { __typename id } }`,
      data: {
        me: { __typename: 'User', id: '1' },
        stale: { __typename: 'Post', id: '8' },
      },
    });
    // Orphan Post:8: the pointer goes, the entity stays until gc().
    cache.modify({ id: 'ROOT_QUERY', fields: { stale: (_v, { DELETE }) => DELETE } });
    // Retained on purpose, reachable from no root.
    cache.writeFragment({
      id: 'Post:5',
      fragment: gql`fragment Kept on Post { id title }`,
      data: { __typename: 'Post', id: '5', title: 'kept' },
    });
    cache.retain('Post:5');
    return cache.extract() as Record<string, Record<string, unknown>>;
  }

  it('the fixture really is Apollo output carrying __META', () => {
    const snap = realSnapshot();
    expect(snap.__META).toEqual({ extraRootIds: ['Post:5'] });
  });

  it('does not report a retained entity as unreachable', () => {
    const { findings } = inspectDanglingRefs({ cache: realSnapshot() });
    expect(findings.filter((f) => f.path === 'Post:5')).toEqual([]);
  });

  it('does not treat __META as an entity', () => {
    const snap = realSnapshot();
    const { findings, stats } = inspectDanglingRefs({ cache: snap });
    expect(findings.some((f) => f.path.startsWith('__META'))).toBe(false);
    expect(stats.entityCount).toBe(Object.keys(snap).length - 1);
  });

  it('still reports a genuinely unreachable entity, and only that one', () => {
    const { findings, stats } = inspectDanglingRefs({ cache: realSnapshot() });
    expect(findings.map((f) => `${f.kind} ${f.path}`)).toEqual(['UNREACHABLE_ENTITY Post:8']);
    expect(stats.unreachableCount).toBe(1);
  });

  it('keeps a normally reachable entity clean', () => {
    const { findings } = inspectDanglingRefs({ cache: realSnapshot() });
    expect(findings.some((f) => f.path === 'User:1')).toBe(false);
  });

  it('follows refs out of a retained entity', () => {
    const snap = realSnapshot();
    snap['Post:5'].author = { __ref: 'User:2' };
    snap['User:2'] = { __typename: 'User', id: '2' };
    const { findings } = inspectDanglingRefs({ cache: snap });
    expect(findings.some((f) => f.path === 'User:2')).toBe(false);
  });

  it('ignores a malformed extraRootIds instead of throwing or trusting it', () => {
    for (const meta of [{}, { extraRootIds: 'Post:5' }, { extraRootIds: [1, null, 'Post:5'] }]) {
      const snap = { ...realSnapshot(), __META: meta };
      expect(() => inspectDanglingRefs({ cache: snap })).not.toThrow();
    }
    // Only well-formed string ids count: Post:5 is honoured, the junk is not.
    const { findings } = inspectDanglingRefs({
      cache: { ...realSnapshot(), __META: { extraRootIds: [1, null, 'Post:5'] } },
    });
    expect(findings.some((f) => f.path === 'Post:5')).toBe(false);
  });

  it('a cache with no __META behaves exactly as before', () => {
    const { findings } = inspectDanglingRefs({ cache: orphanedPointer.cache });
    expect(comparable(findings)).toEqual(comparable(orphanedPointer.expectedFindings));
  });
});

// ---------------------------------------------------------------------------
// compareQueryToCache
// ---------------------------------------------------------------------------

describe('toMissingEntries (Apollo 3 array vs Apollo 4 single error)', () => {
  const err = { message: 'x', missing: { v: 'Dangling reference to missing User:9 object' } };

  it('passes a v3 array through', () => expect(toMissingEntries([err])).toEqual([err]));
  it('wraps a v4 single MissingFieldError', () => expect(toMissingEntries(err)).toEqual([err]));
  it('returns [] when nothing is missing', () => expect(toMissingEntries(undefined)).toEqual([]));
});

describe('compareQueryToCache', () => {
  it('returns complete=true with no misses when the cache satisfies the query', () => {
    const output = compareQueryToCache({
      cache: fixtures[0].cache,
      query: `
        query GetUser($id: ID!) {
          user(id: $id) {
            id
            name
            avatar { url }
          }
        }
      `,
      variables: { id: '1' },
    });

    expect(output.complete).toBe(true);
    expect(output.misses).toEqual([]);
    expect(output.satisfiedFields).toEqual(expect.arrayContaining(['user', 'user.id', 'user.name', 'user.avatar']));
  });

  it('reports dangling refs and missing fields with stable path + reason', () => {
    const output = compareQueryToCache({
      cache: orphanedPointer.cache,
      query: `
        query GetUser($id: ID!) {
          user(id: $id) {
            id
            avatar { url }
            posts { id title }
            email
          }
        }
      `,
      variables: { id: '2' },
    });

    expect(output.complete).toBe(false);
    expect(output.misses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          entityId: 'User:2',
          path: 'user.avatar',
          reason: 'DANGLING_REF',
        }),
        expect.objectContaining({
          entityId: 'User:2',
          path: 'user.email',
          reason: 'MISSING_FIELD',
        }),
      ]),
    );
  });

  it('classifies missing fields on inline non-entity objects as NOT_NORMALIZED', () => {
    const output = compareQueryToCache({
      cache: {
        ROOT_QUERY: { __typename: 'Query', me: { __ref: 'User:1' } },
        'User:1': {
          __typename: 'User',
          id: '1',
          profile: { bio: 'hi' },
        },
      },
      query: '{ me { profile { bio location } } }',
    });

    expect(output.complete).toBe(false);
    expect(output.misses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'me.profile.location',
          reason: 'NOT_NORMALIZED',
        }),
      ]),
    );
  });
});

// ---------------------------------------------------------------------------
// patchCache
// ---------------------------------------------------------------------------

describe('patchCache', () => {
  const restored = () => new InMemoryCache().restore(orphanedPointer.cache);

  it('throws a ZodError before touching the cache', () => {
    const cache = restored();
    const before = cache.extract();

    expect(() => patchCache(cache, { operations: [] })).toThrow(ZodError);
    expect(() => patchCache(cache, { operations: [{ type: 'demolish' }] })).toThrow(ZodError);
    expect(() => patchCache(cache, {})).toThrow(ZodError);

    expect(cache.extract()).toEqual(before);
  });

  it('evicts an entity and reports the change', () => {
    const cache = restored();

    const output = patchCache(cache, { operations: [{ type: 'evict', id: 'Post:999' }] });

    expect(output.dryRun).toBe(false);
    expect(output.results).toHaveLength(1);
    expect(output.results[0].changed).toBe(true);
    expect(cache.extract()['Post:999']).toBeUndefined();
  });

  it('leaves the cache untouched on a dry run', () => {
    const cache = restored();
    const before = cache.extract();

    const output = patchCache(cache, {
      dryRun: true,
      gc: true,
      operations: [
        { type: 'evict', id: 'Post:999' },
        { type: 'modify', id: 'User:2', fields: { avatar: { action: 'DELETE' } } },
        { type: 'modify', id: 'User:2', fields: { posts: { action: 'PRUNE_DANGLING_REFS' } } },
      ],
    });

    expect(output.dryRun).toBe(true);
    expect(output.results).toHaveLength(3);
    for (const result of output.results) expect(result.changed).toBe(false);
    expect(output.collected).toEqual([]);
    expect(cache.extract()).toEqual(before);
  });

  it('records an error when modify/evict targets an entity that is not in the cache', () => {
    const cache = restored();

    const output = patchCache(cache, {
      operations: [
        { type: 'modify', id: 'Usr:2', fields: { avatar: { action: 'DELETE' } } },
        { type: 'evict', id: 'Ghost:9' },
        // Real entity, field absent: a legitimate no-op, no error.
        { type: 'modify', id: 'User:2', fields: { nope: { action: 'DELETE' } } },
      ],
    });

    expect(output.results.map((r) => r.changed)).toEqual([false, false, false]);
    expect(output.results[0].error).toBe('entity not found: Usr:2');
    expect(output.results[1].error).toBe('entity not found: Ghost:9');
    expect(output.results[2].error).toBeUndefined();
  });

  it('flags a missing entity on a dry run too', () => {
    const output = patchCache(restored(), {
      dryRun: true,
      operations: [{ type: 'evict', id: 'Ghost:9' }],
    });

    expect(output.results[0].error).toBe('entity not found: Ghost:9');
  });

  it('reports ids that only exist on the object prototype as missing', () => {
    const ids = ['constructor', 'toString', 'hasOwnProperty'];
    const output = patchCache(restored(), {
      operations: ids.map((id) => ({ type: 'evict', id })),
    });

    expect(output.results.map((r) => r.error)).toEqual(ids.map((id) => `entity not found: ${id}`));
  });

  it('does not flag an entity that exists only in an optimistic layer', () => {
    const cache = restored();
    cache.recordOptimisticTransaction((proxy) => {
      proxy.writeFragment({
        id: 'Temp:1',
        fragment: gql`
          fragment TempFields on Temp {
            id
          }
        `,
        data: { __typename: 'Temp', id: '1' },
      });
    }, 'optimistic-1');

    const output = patchCache(cache, { dryRun: true, operations: [{ type: 'evict', id: 'Temp:1' }] });

    expect(output.results[0].error).toBeUndefined();
  });

  it('atomic only rolls back on a thrown op, so a missing target stays a recorded error', () => {
    const cache = restored();

    const output = patchCache(cache, {
      atomic: true,
      operations: [
        { type: 'evict', id: 'User:2' },
        { type: 'evict', id: 'Ghost:9' },
      ],
    });

    expect(output.results[0].changed).toBe(true);
    expect(output.results[1].error).toBe('entity not found: Ghost:9');
    expect(cache.extract()).not.toHaveProperty('User:2');
  });
});
