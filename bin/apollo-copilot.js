#!/usr/bin/env node
/**
 * CLI entry point for apollo-cache-copilot.
 *
 * Subcommands:
 *   apollo-copilot [mcp]              Start the Stdio MCP server (default if no args)
 *   apollo-copilot inspect FILE       Read a JSON cache snapshot and print diagnostics
 *                                     (--json: raw JSON; --fail-on-findings: exit 3 if any finding)
 *   apollo-copilot install-cursor     Write this server into Cursor's mcp.json
 *   apollo-copilot install-claude     Write this server into Claude Desktop's config
 *   apollo-copilot feedback           Print the feature-request link
 *
 * All logic lives in dist/; this file only dispatches and handles errors.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { startStdioServer, runInspectDanglingRefs, Tracer, formatTraceSummary } from '../dist/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const [_node, _script, command, arg] = process.argv;
const cmd = command?.toLowerCase();

/**
 * Parse a JSON file into a cache snapshot.
 * Exits with code 2 on parse error (following Unix convention for bad input).
 */
async function readCacheSnapshot(filePath) {
  try {
    const fullPath = path.resolve(filePath);
    const content = fs.readFileSync(fullPath, 'utf-8');
    return JSON.parse(content);
  } catch (err) {
    if (err instanceof SyntaxError) {
      console.error(`[apollo-copilot] JSON parse error in ${filePath}:`, err.message);
    } else if (err.code === 'ENOENT') {
      console.error(`[apollo-copilot] file not found: ${filePath}`);
    } else if (err.code === 'EACCES') {
      console.error(`[apollo-copilot] permission denied: ${filePath}`);
    } else {
      console.error(`[apollo-copilot] failed to read ${filePath}:`, err.message);
    }
    process.exit(2);
  }
}

/**
 * Format and print diagnostic results.
 */
function printDiagnostic(result) {
  const { findings, stats } = result;

  console.log('\n━━ Cache Diagnostic ━━\n');

  // Stats header
  console.log(`Entities: ${stats.entityCount} | Refs: ${stats.refCount} | ` +
              `Dangling: ${stats.danglingCount} | Unreachable: ${stats.unreachableCount} | ` +
              `Identity risk: ${stats.identityRiskCount}\n` +
              (stats.embeddedSuppressedCount ? `MISSING_ID skipped (--embedded-types): ${stats.embeddedSuppressedCount}\n` : ''));

  const candidates = result.embeddedCandidates ?? [];
  // Typenames come from production cache data. Only valid GraphQL Names are printed (and put in the
  // copy-paste flag): anything else could carry shell metacharacters, newlines or a redacted token.
  const GRAPHQL_NAME = /^[_A-Za-z][_0-9A-Za-z]{0,63}$/; // valid GraphQL Name, capped at 64 chars
  const suggestable = candidates.filter((c) => GRAPHQL_NAME.test(c.typename));
  const omitted = candidates.length - suggestable.length;
  if (suggestable.length > 0) {
    const shown = suggestable.slice(0, 10);
    const more = suggestable.length - shown.length;
    console.log('Types never carrying an id (candidates for --embedded-types): ' +
      shown.map((c) => `${c.typename} (${c.count})`).join(', ') + (more > 0 ? `, +${more} more` : ''));
    console.log('  If these are embedded value objects by design, re-run with ' +
      `--embedded-types=${shown.map((c) => c.typename).join(',')}`);
    console.log('  A query that forgot `id` looks the same, so check before listing a type.');
  }
  if (omitted > 0) {
    const note = `${omitted} candidate type(s) with non-standard names not shown; see --json`;
    console.log(suggestable.length > 0 ? `  (${note})` : `Embedded-type candidates: ${note}`);
  }
  if (suggestable.length > 0 || omitted > 0) console.log();
  if (findings.length === 0) {
    console.log('✓ Cache is clean: no findings.\n');
    return;
  }

  // Group findings by kind
  const byKind = {};
  for (const f of findings) {
    if (!byKind[f.kind]) byKind[f.kind] = [];
    byKind[f.kind].push(f);
  }

  // Print each kind
  const kinds = ['ORPHANED_REF', 'UNREACHABLE_ENTITY', 'MISSING_TYPENAME', 'MISSING_ID', 'UNSCOPED_IDENTITY_FIELD'];
  for (const kind of kinds) {
    if (!byKind[kind]) continue;

    const group = byKind[kind];
    const icon = {
      'ORPHANED_REF': '⚠',
      'UNREACHABLE_ENTITY': '🗑',
      'MISSING_TYPENAME': '❌',
      'MISSING_ID': '❌',
      'UNSCOPED_IDENTITY_FIELD': '🔓',
    }[kind] || '?';

    console.log(`${icon}  ${kind} (${group.length})`);
    for (const f of group) {
      console.log(`   • ${f.path}${f.danglingRef ? ` → ${f.danglingRef}` : ''}`);
      if (f.message) console.log(`     ${f.message}`);
    }
    console.log();
  }
}

const USAGE = `Usage:
  apollo-copilot [mcp]              Start MCP server (default)
  apollo-copilot inspect FILE       Diagnose a cache snapshot (--json, --fail-on-findings: exit 3 on findings, --embedded-types=A,B)
  apollo-copilot install-cursor     Register with Cursor (add --project for repo-local)
  apollo-copilot install-claude     Register with Claude Desktop
  apollo-copilot feedback           Tell us what to build next (prints a link)
  apollo-copilot --help, -h         Show this help
  apollo-copilot --version, -v      Show version`;

const SERVER_ENTRY = {
  command: 'npx',
  args: ['-y', '-p', 'apollo-cache-copilot@latest', 'apollo-copilot-mcp'],
};

/**
 * Merge the apollo-cache-copilot server into a client's mcpServers config file,
 * creating the file/dir if needed. Never touches other servers already there.
 */
function registerMcpServer(file, restartHint) {
  const dir = path.dirname(file);

  let config = { mcpServers: {} };
  if (fs.existsSync(file)) {
    try {
      config = JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch (err) {
      console.error(`[apollo-copilot] ${file} has invalid JSON, refusing to overwrite: ${err.message}`);
      process.exit(1);
    }
    if (!config.mcpServers) config.mcpServers = {};
  }

  config.mcpServers['apollo-cache-copilot'] = SERVER_ENTRY;

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + '\n');
  console.log(`[apollo-copilot] registered MCP server → ${file}`);
  console.log(restartHint);
}

function installCursor(scopeArg) {
  const project = scopeArg === '--project';
  const dir = project ? path.join(process.cwd(), '.cursor') : path.join(os.homedir(), '.cursor');
  registerMcpServer(path.join(dir, 'mcp.json'), 'Restart Cursor (or reload window) to pick it up.');
}

function claudeDesktopConfigPath() {
  switch (process.platform) {
    case 'darwin':
      return path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
    case 'win32':
      return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
    default:
      return path.join(os.homedir(), '.config', 'Claude', 'claude_desktop_config.json');
  }
}

function installClaude() {
  registerMcpServer(claudeDesktopConfigPath(), 'Restart Claude Desktop to pick it up.');
}

/**
 * Main entry point.
 */
async function main() {
  if (!cmd || cmd === 'mcp') {
    // Default: start MCP server
    try {
      await startStdioServer();
    } catch (err) {
      console.error('[apollo-copilot] failed to start MCP server:', err.message);
      process.exit(1);
    }
  } else if (cmd === 'inspect') {
    // Inspect subcommand
    const rest = process.argv.slice(3);
    const failOnFindings = rest.includes('--fail-on-findings');
    const json = rest.includes('--json');
    const file = rest.find((a) => !a.startsWith('--'));
    // --embedded-types=Money,PageInfo: typenames that are embedded value objects by design.
    // Strict on purpose: a misspelled or empty flag must fail, not silently report the full flood.
    const KNOWN = ['--', '--json', '--fail-on-findings', '--help'];
    const embeddedFlags = rest.filter((a) => a.startsWith('--embedded-types='));
    const badFlag = rest.find((a) => a.startsWith('--') && !KNOWN.includes(a) && !a.startsWith('--embedded-types='));
    const embeddedTypenames = embeddedFlags.length
      ? embeddedFlags[0].slice('--embedded-types='.length).split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    if (badFlag || embeddedFlags.length > 1 || (embeddedTypenames && embeddedTypenames.length === 0)) {
      console.error(
        badFlag
          ? `[apollo-copilot] unknown option ${badFlag}; use --embedded-types=A,B (with =, no space)`
          : '[apollo-copilot] --embedded-types needs one non-empty list: --embedded-types=A,B',
      );
      process.exit(2);
    }
    if (!file) {
      console.error('[apollo-copilot] inspect requires a file path');
      console.error('Usage: apollo-copilot inspect <cache-snapshot.json> [--json] [--fail-on-findings] [--embedded-types=A,B]');
      process.exit(2);
    }

    try {
      const cache = await readCacheSnapshot(file);
      const tracer = new Tracer();
      const result = tracer.measure(
        'inspectDanglingRefs',
        () => runInspectDanglingRefs({ cache, includeIdentityRisk: true, embeddedTypenames }),
        { entityCount: (r) => r.stats.entityCount },
      );
      if (json) {
        // Raw tool result only: no banner, no telemetry, so stdout parses as JSON.
        console.log(JSON.stringify(result, null, 2));
      } else {
        printDiagnostic(result);
        console.log(formatTraceSummary(tracer.export()));
        console.log();
      }
      if (failOnFindings && result.findings.length > 0) process.exitCode = 3;
    } catch (err) {
      console.error('[apollo-copilot] inspect failed:', err.message);
      process.exit(1);
    }
  } else if (cmd === 'install-cursor') {
    installCursor(arg);
  } else if (cmd === 'install-claude') {
    installClaude();
  } else if (cmd === 'feedback') {
    // ponytail: prints a link, no network/telemetry; swap for a form URL if issues get too little traffic
    console.log(
      'What should apollo-cache-copilot do next? Tell us (1 min, GitHub account needed):\n' +
        '  https://github.com/nihar777/apollo-cache-copilot/issues/new?template=feature_request.yml'
    );
  } else if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
    console.log(USAGE);
  } else if (cmd === '--version' || cmd === '-v') {
    const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8'));
    console.log(pkg.version);
  } else {
    console.error(`[apollo-copilot] unknown command: ${cmd}`);
    console.error(USAGE);
    process.exit(2);
  }
}

main().catch((err) => {
  console.error('[apollo-copilot] unexpected error:', err);
  process.exit(1);
});
