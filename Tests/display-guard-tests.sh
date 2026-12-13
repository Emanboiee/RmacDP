#!/bin/bash
# Runs the display guard's state-transition tests offline.
#
# The pure guard logic lives in Sources/main.swift (the app has no package
# manifest and build-app.sh only compiles Sources/*.swift), so this extracts the
# marked core block, compiles it with the assertions, and executes the result.
# No display APIs, app launches, or live connections are involved.
set -euo pipefail
cd -- "$(dirname -- "$0")/.."

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

awk '
  /^\/\/ BEGIN display-guard-core$/ { copying = 1 }
  copying { print }
  /^\/\/ END display-guard-core$/ { copying = 0 }
' Sources/main.swift > "$tmp/Core.swift"

if ! grep -q 'struct BuiltInDisplayGuard' "$tmp/Core.swift"; then
  echo "display-guard tests: core block missing from Sources/main.swift" >&2
  exit 1
fi

/usr/bin/swiftc -parse-as-library "$tmp/Core.swift" Tests/display-guard-transitions.swift \
  -o "$tmp/display-guard-tests"
"$tmp/display-guard-tests"
