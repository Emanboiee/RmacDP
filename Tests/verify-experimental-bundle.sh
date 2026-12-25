#!/bin/bash
# Verify the exact bundle about to be deployed, without running it or the installer.
set -euo pipefail
cd "$(dirname "$0")/.."
app=${1:-"$PWD/dist/RmacDP.app"}
contents="$app/Contents"
agent="$contents/Helpers/RmacDP Logout Agent.app"
setup="$contents/Resources/LogoutSetup"
executable="$contents/MacOS/RmacDP"
for bundle in "$app" "$agent"; do
    /usr/bin/codesign --verify --deep --strict "$bundle"
    entitlements=$(/usr/bin/codesign -d --verbose=2 --entitlements - "$bundle" 2>&1)
    signature_info=$(/usr/bin/codesign -d --verbose=4 "$bundle" 2>&1)
    grep -q 'com.apple.security.automation.apple-events' <<<"$entitlements"
    grep -q 'flags=.*runtime' <<<"$signature_info"
done
# Hardened runtime must still allow V8 to start; run the bundled node once.
node_entitlements=$(/usr/bin/codesign -d --verbose=2 --entitlements - "$contents/MacOS/node" 2>&1)
grep -q 'com.apple.security.cs.allow-jit' <<<"$node_entitlements"
[[ "$node_entitlements" != *'apple-events'* ]]
"$contents/MacOS/node" -e 'process.exit(process.versions.node ? 0 : 1)' 
test "$(plutil -extract CFBundleIdentifier raw "$contents/Info.plist")" = local.rmacdp.experimental
test "$(plutil -extract CFBundleIdentifier raw "$agent/Contents/Info.plist")" = local.rmacdp.logout-agent
test -x "$agent/Contents/MacOS/RmacDP Logout Agent"
test -x "$executable"
test -x "$contents/MacOS/node"
test -s "$contents/Resources/Node-LICENSE"
test "$(plutil -extract CFBundleName raw "$contents/Info.plist")" = RmacDP
cmp install-logout-helper.sh "$setup/install-logout-helper.sh"
cmp Sources/rmacdp-logout "$setup/Sources/rmacdp-logout"
cmp optimize-second-account.sh "$contents/Resources/LiteDesktop/optimize-second-account.sh"
test -x "$contents/Resources/LiteDesktop/optimize-second-account.sh"
cmp quick-setup.sh "$contents/Resources/QuickSetup/quick-setup.sh"
test -x "$contents/Resources/QuickSetup/quick-setup.sh"
cmp Sources/viewer-relay.mjs "$contents/Resources/viewer-relay.mjs"
cmp Sources/remote-clicker.js "$contents/Resources/noVNC-ARD/remote-clicker.js"
for excluded in ard/hp/vendor/libav/sources ard/tests noVNC/app/locale; do
    test ! -e "$contents/Resources/noVNC-ARD/$excluded"
done
diff -qr -x remote-clicker.js -x sources -x tests -x locale Vendor/noVNC-ARD "$contents/Resources/noVNC-ARD"
for src in Sources/main.swift Sources/DesktopViewer.swift; do
    if [[ "$src" -nt "$executable" ]]; then
        echo "Viewer predates $src. Rebuild before deploying." >&2
        exit 1
    fi
done
if [[ Sources/LogoutAgent/main.swift -nt "$agent/Contents/MacOS/RmacDP Logout Agent" ]]; then
    echo 'The packaged agent predates its source. Rebuild the agent before the viewer.' >&2
    exit 1
fi
echo 'Verified signatures, logout setup, app identities, resources and source timestamps.'
