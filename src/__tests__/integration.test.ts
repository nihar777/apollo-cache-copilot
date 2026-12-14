/**
 * Integration tests: public API exports and CLI entry points.
 *
 * Verify that:
 * 1. dist/index.js exports all required types and functions
 * 2. CLI subcommands (mcp, inspect) work correctly
 */

import { describe, expect, it } from 'vitest';

import { readFileSync, existsSync, mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { execSync, spawnSync } from 'child_process';

describe('integration: public API exports', () => {
  it('dist/index.js exists and is importable', async () => {
    const distIndex = await import('../../dist/index.js');
    expect(distIndex).toBeDefined();
  });

  it('exports all schemas from schemas/tools.js', async () => {
    const api = (await import('../../dist/index.js')) as unknown as Record<string, unknown>;
    const schemas = [
      'StoreObjectSchema',
      'NormalizedCacheSchema',
      'FindingKindSchema',
      'FindingSchema',
      'InspectDanglingRefsInputSchema',
      'InspectDanglingRefsOutputSchema',
      'CompareQueryToCacheInputSchema',
      'CompareQueryToCacheOutputSchema',
      'FieldPatchSchema',
      'PatchOperationSchema',
      'PatchCacheInputSchema',
      'PatchCacheOutputSchema',
      'PatchCacheMcpInputSchema',
      'PatchCacheMcpOutputSchema',
      'DiagnoseCacheGraphInputSchema',
      'DiagnoseCacheGraphOutputSchema',
    ];
    for (const schema of schemas) {
      expect(api[schema]).toBeDefined();
    }
  });

  it('exports agent state and annotations', async () => {
    const api = await import('../../dist/index.js');
    expect(api.CacheAgentAnnotation).toBeDefined();
  });

  it('exports graph functions', async () => {
    const api = await import('../../dist/index.js');
    expect(api.buildCacheAgentGraph).toBeDefined();
    expect(api.cacheAgentGraph).toBeDefined();
    expect(api.inspectorNode).toBeDefined();
    expect(api.reasonerNode).toBeDefined();
    expect(api.patcherNode).toBeDefined();
  });

  it('exports tools', async () => {
    const api = await import('../../dist/index.js');
    expect(api.inspectDanglingRefs).toBeDefined();
    expect(api.compareQueryToCache).toBeDefined();
    expect(api.patchCache).toBeDefined();
  });

  it('exports MCP server', async () => {
    const api = await import('../../dist/index.js');
    expect(api.SERVER_NAME).toBe('apollo-cache-copilot');
    // Against package.json rather than a literal: pinning the literal is what
    // let SERVER_VERSION sit at 1.0.0 through two releases without failing.
    const pkg = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf-8'),
    ) as { version: string };
    expect(api.SERVER_VERSION).toBe(pkg.version);
    expect(api.runInspectDanglingRefs).toBeDefined();
    expect(api.runCompareQueryToCache).toBeDefined();
    expect(api.runPatchCache).toBeDefined();
    expect(api.runDiagnoseCacheGraph).toBeDefined();
    expect(api.createServer).toBeDefined();
    expect(api.startStdioServer).toBeDefined();
  });
});

describe('integration: CLI entry points', () => {
  it('bin/apollo-copilot.js exists and is executable', () => {
    const binPath = new URL('../../bin/apollo-copilot.js', import.meta.url).pathname;
    expect(existsSync(binPath)).toBe(true);

    const stat = readFileSync(binPath, { encoding: null, flag: 'r' });
    const content = stat.toString('utf-8', 0, 100);
    expect(content).toContain('#!/usr/bin/env node');
  });

  it('CLI finding kinds and icons match the emitted finding kinds', async () => {
    const source = readFileSync(new URL('../../bin/apollo-copilot.js', import.meta.url), 'utf-8');
    const api = (await import('../../dist/index.js')) as unknown as {
      FindingKindSchema: { options: readonly string[] };
    };
    const expectedKinds = [...api.FindingKindSchema.options].sort();
    const kinds = source.match(/const kinds = \[([\s\S]*?)\];/)?.[1] ?? '';
    const icons = source.match(/const icon = \{([\s\S]*?)\}\[kind\]/)?.[1] ?? '';
    const listedKinds = [...kinds.matchAll(/'([A-Z_]+)'/g)].map((match) => match[1]).sort();
    const iconKinds = [...icons.matchAll(/'([A-Z_]+)'/g)].map((match) => match[1]).sort();

    // A parse miss must not look like an empty mapping: fail loudly if the regexes stop matching.
    expect(kinds).not.toBe('');
    expect(icons).not.toBe('');
    expect(listedKinds).toEqual(expectedKinds);
    expect(iconKinds).toEqual(expectedKinds);
  });

  // CLI-spawning tests get 30s: on the Node 20 CI runner 8 spawns took 5137ms and 4 took 4209ms
  // against the 5s default (main CI run 49272314045); Node 22 did the same work in 3084ms.
  it('inspect exits 0 on findings by default and 3 only with --fail-on-findings', () => {
    const bin = new URL('../../bin/apollo-copilot.js', import.meta.url).pathname;
    const dir = mkdtempSync(join(tmpdir(), 'apollo-copilot-'));
    const clean = join(dir, 'clean.json');
    const dirty = join(dir, 'dirty.json');
    writeFileSync(clean, JSON.stringify({ ROOT_QUERY: { __typename: 'Query' } }));
    writeFileSync(
      dirty,
      JSON.stringify({ ROOT_QUERY: { __typename: 'Query', me: { __ref: 'User:1' } } }),
    );
    const run = (...args: string[]) => spawnSync('node', [bin, 'inspect', ...args]).status;

    expect(run(clean, '--fail-on-findings')).toBe(0);
    expect(run(dirty)).toBe(0);
    expect(run(dirty, '--fail-on-findings')).toBe(3);
    expect(run('--fail-on-findings', dirty)).toBe(3);
    rmSync(dir, { recursive: true });
  }, 30_000);

  it('inspect --embedded-types skips listed MISSING_ID, reports the count, and rejects bad flags', () => {
    const bin = new URL('../../bin/apollo-copilot.js', import.meta.url).pathname;
    const dir = mkdtempSync(join(tmpdir(), 'apollo-copilot-'));
    const file = join(dir, 'embedded.json');
    writeFileSync(file, JSON.stringify({ ROOT_QUERY: { __typename: 'Query', price: { __typename: 'Money', amount: 5 } } }));
    const run = (...args: string[]) => spawnSync('node', [bin, 'inspect', file, ...args], { encoding: 'utf-8' });

    const plain = JSON.parse(run('--json').stdout);
    expect(plain.findings.map((f: { kind: string }) => f.kind)).toContain('MISSING_ID');
    expect(plain.stats.embeddedSuppressedCount).toBe(0);

    const listed = JSON.parse(run('--json', '--embedded-types=Money').stdout);
    expect(listed.findings.map((f: { kind: string }) => f.kind)).not.toContain('MISSING_ID');
    expect(listed.stats.embeddedSuppressedCount).toBe(1);
    expect(run('--embedded-types=Money').stdout).toContain('MISSING_ID skipped');

    // Space form, typo, empty value and repeated flag must fail loudly, not run with the option dropped.
    const rejects = (reason: string, ...args: string[]) => {
      const r = run(...args);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain(reason);
    };
    rejects('unknown option', '--embedded-types', 'Money');
    rejects('unknown option', '--embeded-types=Money');
    rejects('non-empty list', '--embedded-types=');
    rejects('non-empty list', '--embedded-types=A', '--embedded-types=B');
    // `--` (end of options) must keep working: it worked before this flag existed.
    expect(run('--json', '--').status).toBe(0);
    rmSync(dir, { recursive: true });
  }, 30_000);

  // Spawns the CLI twice; 30s for the same slow-runner reason as the tests above.
  it('inspect suggests candidate embedded types and the suggestion disappears once listed', () => {
    const bin = new URL('../../bin/apollo-copilot.js', import.meta.url).pathname;
    const dir = mkdtempSync(join(tmpdir(), 'apollo-copilot-'));
    const file = join(dir, 'candidates.json');
    writeFileSync(file, JSON.stringify({ ROOT_QUERY: { __typename: 'Query', price: { __typename: 'Money', amount: 5 } } }));
    const run = (...args: string[]) => spawnSync('node', [bin, 'inspect', file, ...args], { encoding: 'utf-8' });

    const first = run();
    expect(first.stdout).toContain('Types never carrying an id');
    expect(first.stdout).toContain('Money (1)');
    expect(first.stdout).toContain('--embedded-types=Money');

    const listed = run('--embedded-types=Money');
    expect(listed.stdout).not.toContain('Types never carrying an id');
    rmSync(dir, { recursive: true });
  }, 30_000);

  // Typenames are production data: a hostile one must never reach the printed command or forge a banner line.
  it('inspect prints only valid GraphQL names in the suggestion and truncates to ten', () => {
    const bin = new URL('../../bin/apollo-copilot.js', import.meta.url).pathname;
    const dir = mkdtempSync(join(tmpdir(), 'apollo-copilot-'));
    const file = join(dir, 'hostile.json');
    const root: Record<string, unknown> = { __typename: 'Query' };
    ['A;rm -rf ~', 'B --json', 'Line\nForged', 'has,comma', ' Spaced '].forEach((t, i) => (root[`h${i}`] = { __typename: t, v: 1 }));
    for (let i = 0; i < 12; i++) root[`t${i}`] = { __typename: `Type${String(i).padStart(2, '0')}`, v: 1 };
    writeFileSync(file, JSON.stringify({ ROOT_QUERY: root }));
    const out = spawnSync('node', [bin, 'inspect', file], { encoding: 'utf-8' }).stdout;

    expect(out).toContain('+2 more');
    expect(out).toContain('--embedded-types=Type00,Type01');
    expect(out).toContain('5 candidate type(s) with non-standard names not shown');
    // Standalone case: nothing valid to suggest, so the note must not look like an orphaned continuation.
    const bad = join(dir, 'allbad.json');
    writeFileSync(bad, JSON.stringify({ ROOT_QUERY: { __typename: 'Query', a: { __typename: 'Bad Name', v: 1 }, b: { __typename: 'T'.repeat(80), v: 1 } } }));
    const lone = spawnSync('node', [bin, 'inspect', bad], { encoding: 'utf-8' }).stdout;
    expect(lone).toContain('Embedded-type candidates: 2 candidate type(s) with non-standard names not shown');
    expect(lone).not.toContain('Types never carrying an id');
    for (const bad of ['rm -rf', 'B --json', 'Forged', 'has,comma', 'Spaced']) {
      expect(out.split('Types never carrying')[1]?.split('\n').slice(0, 4).join('\n')).not.toContain(bad);
    }
    rmSync(dir, { recursive: true });
  }, 30_000);

  it('inspect telemetry entities= matches the Entities: figure, not the findings count', () => {
    const bin = new URL('../../bin/apollo-copilot.js', import.meta.url).pathname;
    const dir = mkdtempSync(join(tmpdir(), 'apollo-copilot-'));
    const file = join(dir, 'two-entities.json');
    // Two entities, no findings: the two counts differ, so mixing them up shows.
    writeFileSync(
      file,
      JSON.stringify({
        ROOT_QUERY: { __typename: 'Query', me: { __ref: 'User:1' } },
        'User:1': { __typename: 'User', id: '1' },
      }),
    );

    const out = spawnSync('node', [bin, 'inspect', file]).stdout.toString();

    expect(out).toContain('Entities: 2');
    expect(out).toContain(' entities=2');
    expect(out).not.toContain(' entities=0');
    rmSync(dir, { recursive: true });
  });

  it('inspect --json prints only the raw { findings, stats, embeddedCandidates } as valid JSON', () => {
    const bin = new URL('../../bin/apollo-copilot.js', import.meta.url).pathname;
    const dir = mkdtempSync(join(tmpdir(), 'apollo-copilot-'));
    const dirty = join(dir, 'dirty.json');
    writeFileSync(
      dirty,
      JSON.stringify({ ROOT_QUERY: { __typename: 'Query', me: { __ref: 'User:1' } } }),
    );

    const plain = spawnSync('node', [bin, 'inspect', dirty, '--json']);
    const parsed = JSON.parse(plain.stdout.toString());
    expect(Object.keys(parsed).sort()).toEqual(['embeddedCandidates', 'findings', 'stats']);
    expect(parsed.findings.length).toBeGreaterThan(0);
    expect(plain.status).toBe(0);

    const gated = spawnSync('node', [bin, 'inspect', dirty, '--json', '--fail-on-findings']);
    expect(JSON.parse(gated.stdout.toString()).findings.length).toBeGreaterThan(0);
    expect(gated.status).toBe(3);
    rmSync(dir, { recursive: true });
  });

  it('bin/apollo-copilot-mcp.js still exists (backwards compat)', () => {
    const binPath = new URL('../../bin/apollo-copilot-mcp.js', import.meta.url).pathname;
    expect(existsSync(binPath)).toBe(true);
  });

  it('package.json declares the apollo-copilot, apollo-copilot-mcp and package-named bins', async () => {
    const pkgPath = new URL('../../package.json', import.meta.url).pathname;
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));

    expect(pkg.bin['apollo-copilot']).toBe('bin/apollo-copilot.js');
    expect(pkg.bin['apollo-copilot-mcp']).toBe('bin/apollo-copilot-mcp.js');
    // A bin named after the package is what bare `npx apollo-cache-copilot` runs (MCP Registry clients do
    // exactly that). It must be the dispatcher: bare = stdio server, `inspect FILE` = CLI, not an MCP-only file.
    expect(pkg.bin[pkg.name]).toBe('bin/apollo-copilot.js');
  });

  it('package.json declares exports for ESM', async () => {
    const pkgPath = new URL('../../package.json', import.meta.url).pathname;
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));

    expect(pkg.exports).toBeDefined();
    expect(pkg.exports['.']).toBeDefined();

    // Every `exports` target must be a relative specifier. Node ESM rejects a
    // bare `dist/index.js` with ERR_INVALID_PACKAGE_TARGET, so an import by
    // package name fails for every consumer — while `main`/`types` and any
    // relative import inside the repo keep working, which is what let this ship
    // unnoticed. CI additionally installs the tarball and imports by name.
    for (const [subpath, entry] of Object.entries<Record<string, string>>(pkg.exports)) {
      for (const [condition, target] of Object.entries(entry)) {
        expect(target, `exports["${subpath}"].${condition} must start with "./"`).toMatch(/^\.\//);
      }
    }

    expect(pkg.exports['.'].import).toBe('./dist/index.js');
    expect(pkg.exports['.'].types).toBe('./dist/index.d.ts');
    expect(pkg.exports['./server'].import).toBe('./dist/mcp/server.js');
    expect(pkg.exports['./server'].types).toBe('./dist/mcp/server.d.ts');
  });

  it('package.json main points to dist/index.js', async () => {
    const pkgPath = new URL('../../package.json', import.meta.url).pathname;
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));

    expect(pkg.main).toBe('dist/index.js');
    expect(pkg.types).toBe('dist/index.d.ts');
  });
});
