#!/bin/bash
# Offline verification for RmacDP.
#
# Runs only local, non-destructive checks: Swift typecheck, the display-guard
# state-transition tests, JavaScript syntax (files and inline HTML modules), the
# vendored noVNC-ARD tests, and every Tests/*.mjs except listed helpers. No
# network, no build, no app launch, no system changes.
#
# Usage: bash Tests/check-offline.sh

set -uo pipefail
shopt -s globstar nullglob

ROOT="$(cd -- "$(dirname -- "$0")/.." && pwd)"
cd "$ROOT"

status=0
jobs=$(sysctl -n hw.ncpu 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)
tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/rmacdp-check-offline.XXXXXX")"
trap 'rm -rf "$tmp_dir"' EXIT

section() { printf '\n== %s ==\n' "$1"; }
fail() { printf 'FAIL: %s\n' "$1"; status=1; }

printf 'RmacDP offline verification\n'
printf 'swiftc: %s\n' "$(/usr/bin/swiftc --version 2>/dev/null | head -1)"
printf 'node:   %s\n' "$(node --version 2>/dev/null)"

# Run independent pre-flight phases concurrently, then report in deterministic order.

# 1a. App Swift typecheck
(
    if /usr/bin/swiftc -typecheck Sources/DesktopViewer.swift Sources/main.swift; then
        echo 'OK: Sources/*.swift typecheck'
    else
        exit 1
    fi
) >"$tmp_dir/swift-app.log" 2>&1 &
pid_swift_app=$!

# 1b. LogoutAgent Swift typecheck + shell syntax
(
    rc=0
    /usr/bin/swiftc -typecheck Sources/LogoutAgent/main.swift || rc=1
    for script in build-app.sh bundle-node.sh build-logout-agent.sh signing-identity.sh install-logout-helper.sh optimize-second-account.sh quick-setup.sh Sources/rmacdp-logout; do
        /bin/bash -n "$script" || { printf 'syntax error: %s\n' "$script"; rc=1; }
    done
    [ "$rc" -eq 0 ] && echo 'OK: LogoutAgent typecheck and shell script syntax'
    exit "$rc"
) >"$tmp_dir/swift-agent.log" 2>&1 &
pid_swift_agent=$!

# 2. Display-guard state transitions
bash Tests/display-guard-tests.sh >"$tmp_dir/display-guard.log" 2>&1 &
pid_display_guard=$!

# 3. JavaScript syntax (parallel node --check + inline HTML module check)
js_files=(
    Sources/*.js
    Sources/*.mjs
    Vendor/noVNC-ARD/ard/**/*.js
    Vendor/noVNC-ARD/noVNC/**/*.js
    Vendor/noVNC-ARD/relay/*.mjs
)
(
    rc=0
    if ! printf '%s\0' "${js_files[@]}" \
        | xargs -0 -P "$jobs" -n 1 node --check; then
        rc=1
    else
        echo "OK: ${#js_files[@]} JavaScript files parse"
    fi
    if ! node Tests/embedded-syntax.mjs Vendor/noVNC-ARD/ard.html; then
        echo 'FAIL: inline JavaScript in ard.html'
        rc=1
    fi
    exit "$rc"
) >"$tmp_dir/js-syntax.log" 2>&1 &
pid_js_syntax=$!

# 4. Vendored noVNC-ARD tests
vendor_tests=(Vendor/noVNC-ARD/ard/tests/test.*.js)
(
    if [ "${#vendor_tests[@]}" -gt 0 ]; then
        node --test "${vendor_tests[@]}"
    else
        echo 'no vendor tests found'
        exit 1
    fi
) >"$tmp_dir/vendor-tests.log" 2>&1 &
pid_vendor_tests=$!

# Collect parallel pre-flight results in section order.
section 'Swift typecheck'
if ! wait "$pid_swift_app"; then
    cat "$tmp_dir/swift-app.log"
    fail 'Swift typecheck'
else
    cat "$tmp_dir/swift-app.log"
fi

section 'Logout agent and shell scripts'
if ! wait "$pid_swift_agent"; then
    cat "$tmp_dir/swift-agent.log"
    fail 'Logout agent / shell syntax'
else
    cat "$tmp_dir/swift-agent.log"
fi

section 'Display guard'
if ! wait "$pid_display_guard"; then
    cat "$tmp_dir/display-guard.log"
    fail 'display-guard-tests.sh'
else
    cat "$tmp_dir/display-guard.log"
fi

section 'JavaScript syntax'
if ! wait "$pid_js_syntax"; then
    cat "$tmp_dir/js-syntax.log"
    fail 'JavaScript syntax'
else
    cat "$tmp_dir/js-syntax.log"
fi

section 'Vendor tests'
if ! wait "$pid_vendor_tests"; then
    cat "$tmp_dir/vendor-tests.log"
    fail 'Vendor tests'
else
    cat "$tmp_dir/vendor-tests.log"
fi

# 5. RmacDP's own tests, when present. Every Tests/*.mjs is a test unless it is
#    listed here as a helper: embedded-syntax.mjs is invoked by section 3 and
#    takes file arguments, so node --test must never run it. Discovery does not
#    depend on the file name, so relay/reconnect tests are covered whatever
#    they are called.
section 'Tests/*.mjs'
test_helpers=(Tests/embedded-syntax.mjs)
tests=()
for file in Tests/*.mjs; do
    skip=0
    for helper in "${test_helpers[@]}"; do
        if [ "$file" = "$helper" ]; then
            skip=1
            break
        fi
    done
    [ "$skip" -eq 0 ] && tests+=("$file")
done
if [ "${#tests[@]}" -gt 0 ]; then
    if ! node --test "${tests[@]}"; then
        fail 'Tests/*.mjs'
    fi
else
    echo 'SKIP: no Tests/*.mjs yet'
fi

printf '\n'
if [ "$status" -eq 0 ]; then
    echo 'RESULT: all offline checks passed'
else
    echo 'RESULT: offline checks failed'
fi
exit "$status"
