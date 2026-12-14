import { describe, it, expect } from 'vitest';
import { gql, InMemoryCache } from '@apollo/client/core/index.js';
import { apolloCacheMatchers, toHaveNoDanglingRefs } from '../matchers.js';

expect.extend(apolloCacheMatchers);

declare module 'vitest' {
  interface Assertion<T> {
    toHaveNoDanglingRefs(): T;
  }
}

const clean = {
  ROOT_QUERY: { __typename: 'Query', post: { __ref: 'Post:1' } },
  'Post:1': { __typename: 'Post', id: '1' },
};
const corrupt = {
  ROOT_QUERY: { __typename: 'Query', post: { __ref: 'Post:1' }, me: { __ref: 'User:99' } },
  'Post:1': { __typename: 'Post', id: '1', author: { __ref: 'User:7' } },
};

describe('toHaveNoDanglingRefs', () => {
  it('passes on a clean snapshot', () => {
    expect(clean).toHaveNoDanglingRefs();
  });

  it('fails on a snapshot with dangling refs and names every one', () => {
    let message = '';
    try {
      expect(corrupt).toHaveNoDanglingRefs();
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('found 2');
    expect(message).toContain('User:99');
    expect(message).toContain('User:7');
  });

  it('works with .not', () => {
    expect(corrupt).not.toHaveNoDanglingRefs();
    expect(() => expect(clean).not.toHaveNoDanglingRefs()).toThrow(/none were found/);
  });

  it('accepts a live InMemoryCache and judges what extract() returns', () => {
    const cache = new InMemoryCache();
    cache.writeQuery({
      query: gql`{ post { __typename id } }`,
      data: { post: { __typename: 'Post', id: '1' } },
    });
    expect(cache).toHaveNoDanglingRefs();
    cache.restore({ ROOT_QUERY: { __typename: 'Query', post: { __ref: 'Post:404' } } });
    expect(cache).not.toHaveNoDanglingRefs();
  });

  it('throws a clear error on a value that is not a cache, so .not cannot pass on a typo', () => {
    for (const bad of [null, undefined, 42, 'x', [1], { ROOT_QUERY: 'nope' }]) {
      expect(() => toHaveNoDanglingRefs(bad)).toThrow(/could not be analyzed/);
      expect(() => expect(bad).not.toHaveNoDanglingRefs()).toThrow(/could not be analyzed/);
    }
  });

  it('throws with the cause when extract() throws', () => {
    expect(() => toHaveNoDanglingRefs({ extract: () => { throw new Error('boom'); } })).toThrow(/boom/);
  });

  it('treats an empty snapshot as clean (nothing to dangle)', () => {
    expect({}).toHaveNoDanglingRefs();
  });

  it('known limit: any plain object of objects is read as a cache, so a wrong variable passes', () => {
    // No ref points anywhere, so nothing dangles. The matcher cannot tell this
    // from a cache; pass cache.extract() or the cache itself.
    expect({ user: { name: 'a' }, theme: { dark: true } }).toHaveNoDanglingRefs();
    expect({ cache: { extract: () => ({ ROOT_QUERY: { a: { __ref: 'Gone:1' } } }) } }).toHaveNoDanglingRefs();
  });

  it('shows a short reason, not a JSON dump, when the value is rejected', () => {
    let message = '';
    try {
      toHaveNoDanglingRefs(42);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain('could not be analyzed (');
    expect(message.length).toBeLessThan(200);
    expect(message).not.toContain('"code"');
  });

  it('ignores finding kinds other than ORPHANED_REF', () => {
    // a normalization gap, but no dangling ref
    expect({ ROOT_QUERY: { __typename: 'Query', item: { name: 'inline' } } }).toHaveNoDanglingRefs();
  });

  it('caps the failure message at 10 listed findings', () => {
    const many: Record<string, unknown> = { ROOT_QUERY: { __typename: 'Query' } };
    for (let i = 0; i < 25; i++) (many.ROOT_QUERY as Record<string, unknown>)[`f${i}`] = { __ref: `Gone:${i}` };
    const r = toHaveNoDanglingRefs(many);
    expect(r.message()).toContain('found 25');
    expect(r.message()).toContain('and 15 more');
  });

  it('flags a ref named like an Object.prototype key', () => {
    expect({ ROOT_QUERY: { __typename: 'Query', a: { __ref: 'constructor' } } }).not.toHaveNoDanglingRefs();
  });
});
