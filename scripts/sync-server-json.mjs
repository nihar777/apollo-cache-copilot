// Runs from the npm "version" lifecycle (after `npm version` bumps package.json, before the
// release commit): keep server.json's versions and SERVER_VERSION in src/mcp/server.ts equal to package.json so
// the MCP Registry entry, the running server and the npm package cannot drift.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Resolve from this file, not the cwd, so the revert hint below is always reached.
const root = new URL('../', import.meta.url);
const file = (name) => fileURLToPath(new URL(name, root));

function fail(message) {
  // npm has already bumped package.json when this runs and will not commit or tag on failure.
  console.error(`[sync-server-json] ${message}`);
  console.error('[sync-server-json] Revert the bump before retrying: git checkout package.json package-lock.json');
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(file('package.json'), 'utf8'));
let server;
try {
  server = JSON.parse(readFileSync(file('server.json'), 'utf8'));
} catch (err) {
  fail(`cannot read server.json: ${err.message}`);
}
if (!Array.isArray(server.packages) || server.packages.length === 0) fail('server.json has no packages[] entry');
// Validate every target before writing any, so a failure leaves nothing half-synced.
// SERVER_VERSION is a hardcoded constant; a missed bump failed the 1.6.0 publish test gate.
const serverTs = file('src/mcp/server.ts');
const src = readFileSync(serverTs, 'utf8');
const re = /^(export const SERVER_VERSION = )'[^']*';$/m;
if (!re.test(src)) fail('cannot find `export const SERVER_VERSION = \'...\';` in src/mcp/server.ts');

server.version = pkg.version;
for (const p of server.packages) p.version = pkg.version;
writeFileSync(file('server.json'), `${JSON.stringify(server, null, 2)}\n`);
writeFileSync(serverTs, src.replace(re, `$1'${pkg.version}';`));
