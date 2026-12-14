/**
 * Jest / Vitest matchers for Apollo cache defects.
 *
 *   import { expect } from 'vitest';          // or the Jest global
 *   import { apolloCacheMatchers } from 'apollo-cache-copilot';
 *   expect.extend(apolloCacheMatchers);
 *
 *   expect(client.cache).toHaveNoDanglingRefs();
 *
 * The matcher takes a live cache (anything with `extract()`) or a snapshot
 * object. It imports neither Jest nor Vitest: `expect.extend` only needs
 * `{ pass, message }`, so one implementation serves both.
 */
import { inspectDanglingRefs } from '../tools/inspectDanglingRefs.js';
import type { Finding } from '../schemas/tools.js';

export interface MatcherResult {
  pass: boolean;
  message: () => string;
}

/** Max findings printed in a failure message; the rest are counted. */
const MAX_LISTED = 10;

function isLiveCache(value: unknown): value is { extract: (optimistic?: boolean) => unknown } {
  return typeof value === 'object' && value !== null && typeof (value as { extract?: unknown }).extract === 'function';
}

function describeFindings(findings: Finding[]): string {
  const lines = findings.slice(0, MAX_LISTED).map((f) => `  ${f.path} -> ${f.danglingRef ?? '?'}`);
  if (findings.length > MAX_LISTED) lines.push(`  ...and ${findings.length - MAX_LISTED} more`);
  return lines.join('\n');
}

/**
 * Passes when no `{ __ref }` in the cache points at an entity that is not in
 * it. Judges ORPHANED_REF only; other finding kinds do not fail this matcher.
 */
export function toHaveNoDanglingRefs(received: unknown): MatcherResult {
  // A bad subject THROWS rather than returning pass:false. Returning false
  // would make `expect(typo).not.toHaveNoDanglingRefs()` pass, a green test
  // asserting nothing.
  let snapshot: unknown;
  try {
    snapshot = isLiveCache(received) ? received.extract() : received;
  } catch (error) {
    throw new Error(`toHaveNoDanglingRefs: could not extract the cache: ${(error as Error).message}`);
  }

  let findings: Finding[];
  try {
    findings = inspectDanglingRefs({ cache: snapshot }).findings.filter((f) => f.kind === 'ORPHANED_REF');
  } catch (error) {
    // ZodError's own message is a JSON dump; show only the first issue.
    const issue = (error as { issues?: Array<{ path: PropertyKey[]; message: string }> }).issues?.[0];
    const detail = issue ? `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}` : (error as Error).message;
    throw new Error(
      `toHaveNoDanglingRefs: expected an Apollo cache or a cache.extract() snapshot, but it could not be analyzed (${detail})`,
    );
  }

  const pass = findings.length === 0;
  return {
    pass,
    message: () =>
      pass
        ? 'expected the cache to have dangling refs, but none were found'
        : `expected no dangling refs, found ${findings.length}:\n${describeFindings(findings)}`,
  };
}

/** Pass to `expect.extend(...)`. */
export const apolloCacheMatchers = { toHaveNoDanglingRefs };

/**
 * Type for augmenting your own matcher typings, e.g. in a `.d.ts`:
 *   declare module 'vitest' { interface Assertion<T> extends ApolloCacheMatchers<T> {} }
 *   declare global { namespace jest { interface Matchers<R> extends ApolloCacheMatchers<R> {} } }
 */
export interface ApolloCacheMatchers<R = unknown> {
  toHaveNoDanglingRefs(): R;
}
