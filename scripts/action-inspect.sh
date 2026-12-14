#!/usr/bin/env bash
# Logic of action.yml, kept in a script so CI can run it directly and assert
# the exit code and output. Inputs arrive as environment variables, never
# interpolated into shell by the workflow.
#
# Exit codes: 0 clean, 3 findings that fail the chosen fail-on mode, 2 bad
# input (also what the CLI returns for a missing file), other non-zero from npx.
set -euo pipefail

snapshot=${ACC_SNAPSHOT:-}
if [ -z "$snapshot" ]; then
  echo "::error::snapshot input is required"
  exit 2
fi
package=${ACC_PACKAGE:-apollo-cache-copilot@latest}
embedded=${ACC_EMBEDDED:-}
fail_on=${ACC_FAIL_ON:-all}

case "$fail_on" in
  all | dangling) ;;
  *)
    echo "::error::fail-on must be 'all' or 'dangling', got '$fail_on'"
    exit 2
    ;;
esac

args=(inspect "$snapshot")
if [ -n "$embedded" ]; then args+=("--embedded-types=$embedded"); fi

# `-p` + the bin name works for every version. A bare `npx <package>` only works
# from 1.6.0, the first version with a bin named like the package.
run() { npx --yes -p "$package" apollo-copilot "$@"; }

if [ "$fail_on" = all ]; then
  run "${args[@]}" --fail-on-findings
  exit 0
fi

# fail-on: dangling. `--json` prints only { findings, stats } and exits 0 on
# findings, so the decision is made here, on ORPHANED_REF only.
code=0
json=$(run "${args[@]}" --json) || code=$?
if [ "$code" -ne 0 ]; then
  printf '%s\n' "$json"
  exit "$code"
fi

printf '%s' "$json" | node -e '
let d = "";
process.stdin.on("data", (c) => (d += c)).on("end", () => {
  let parsed;
  try {
    parsed = JSON.parse(d);
  } catch {
    console.error("::error::--json output was not JSON; fail-on: dangling needs apollo-cache-copilot 1.5.0 or later");
    process.exit(2);
  }
  const findings = (parsed && parsed.findings) || [];
  const dangling = findings.filter((f) => f.kind === "ORPHANED_REF");
  const other = findings.length - dangling.length;
  if (dangling.length === 0) {
    console.log("No dangling refs" + (other ? " (" + other + " other finding(s) ignored by fail-on: dangling)" : ""));
    return;
  }
  for (const f of dangling) console.log("ORPHANED_REF " + (f.path || "?") + " -> " + (f.danglingRef || "?"));
  console.error("::error::" + dangling.length + " dangling ref(s)");
  process.exit(3);
});
'
