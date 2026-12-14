/**
 * MCP Registry metadata (server.json) must stay consistent with package.json, or a publish to
 * the registry fails validation (name must equal mcpName; versions must match the npm package).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (file: string) => JSON.parse(readFileSync(new URL(`../../${file}`, import.meta.url), 'utf-8'));

describe('MCP Registry metadata', () => {
  const pkg = read('package.json');
  const server = read('server.json');

  it('server.json name equals package.json mcpName and uses the GitHub namespace', () => {
    expect(server.name).toBe(pkg.mcpName);
    expect(server.name.startsWith('io.github.nihar777/')).toBe(true);
  });

  it('versions match the npm package', () => {
    expect(server.version).toBe(pkg.version);
    expect(server.packages).toHaveLength(1);
    expect(server.packages[0].version).toBe(pkg.version);
    expect(server.packages[0].identifier).toBe(pkg.name);
    expect(server.packages[0].registryType).toBe('npm');
  });

  it('description fits the registry limit of 100 characters and matches package.json', () => {
    expect(server.description.length).toBeLessThanOrEqual(100);
    expect(server.description).toBe(pkg.description);
  });
});
