#!/bin/bash
# Full-featured app. Keep the historical identifier for settings and upgrades.
set -euo pipefail
cd -- "$(dirname -- "$0")"

# shellcheck source=signing-identity.sh
source ./signing-identity.sh

swiftc=${RMACDP_SWIFTC:-/usr/bin/swiftc}
codesign=${RMACDP_CODESIGN:-/usr/bin/codesign}

readonly app_name="RmacDP"
readonly app_path="$PWD/dist/$app_name.app"
readonly stable_app="$PWD/RmacDP.app"
readonly stage_root="$PWD/.build-experimental"
readonly stage_app="$stage_root/$app_name.app"
readonly bundle_id="local.rmacdp.experimental"
readonly executable_name="$app_name"

die() { printf 'error: %s\n' "$*" >&2; exit 1; }

system_node=false
if [[ "${1:-}" == --system-node ]]; then system_node=true; shift; fi
[[ $# -eq 0 ]] || die "usage: $0 [--system-node]"

# Hard guard: the install target must never be the stable bundle.
[[ "$app_path" != "$stable_app" ]] || die "refusing to build over the stable app"
[[ "$app_path" == "$PWD/dist/RmacDP.app" ]] || die "unexpected install target: $app_path"

for f in Sources/Info.plist Sources/RmacDP.entitlements.plist Sources/LogoutAgent.entitlements.plist Sources/Node.entitlements.plist \
         Sources/DesktopViewer.swift Sources/main.swift \
         Sources/remote-clicker.js Sources/viewer-relay.mjs \
         install-logout-helper.sh Sources/rmacdp-logout optimize-second-account.sh quick-setup.sh; do
  [[ -f "$f" ]] || die "missing source file: $f"
done
[[ -d Vendor/noVNC-ARD ]] || die "missing vendor directory: Vendor/noVNC-ARD"

# --- clean stage -------------------------------------------------------------
rm -rf "$stage_root"
mkdir -p "$PWD/dist" "$stage_app/Contents/MacOS" "$stage_app/Contents/Resources"

# --- bundle metadata ---------------------------------------------------------
plist="$stage_app/Contents/Info.plist"
cp Sources/Info.plist "$plist"
plutil -replace CFBundleIdentifier -string "$bundle_id" "$plist"
plutil -replace CFBundleExecutable -string "$executable_name" "$plist"
plutil -replace CFBundleName -string "$app_name" "$plist"
if plutil -extract CFBundleDisplayName raw "$plist" >/dev/null 2>&1; then
  plutil -replace CFBundleDisplayName -string "$app_name" "$plist"
else
  plutil -insert CFBundleDisplayName -string "$app_name" "$plist"
fi
ae_desc="RmacDP uses System Events to request a normal macOS logout when you close the remote desktop."
if plutil -extract NSAppleEventsUsageDescription raw "$plist" >/dev/null 2>&1; then
  plutil -replace NSAppleEventsUsageDescription -string "$ae_desc" "$plist"
else
  plutil -insert NSAppleEventsUsageDescription -string "$ae_desc" "$plist"
fi
# The official arm64 Node binary requires 13.5. The optional development
# build uses the developer's own Node installation.
target=arm64-apple-macos13.0
if ! "$system_node"; then
  target=arm64-apple-macos13.5
  plutil -replace LSMinimumSystemVersion -string 13.5 "$plist"
  bash ./bundle-node.sh "$stage_app/Contents"
fi
plutil -lint "$plist" >/dev/null

# --- resources (runtime vendor files only) ----------
cp Sources/Icons/RmacDP{Dark,Light}.icns "$stage_app/Contents/Resources/"
ditto Vendor/noVNC-ARD "$stage_app/Contents/Resources/noVNC-ARD"
# Keep LGPL source tarballs, vendor unit tests, and unused noVNC locales in git,
# not inside the distributed app bundle (~16.7 MB saved).
rm -rf \
  "$stage_app/Contents/Resources/noVNC-ARD/ard/hp/vendor/libav/sources" \
  "$stage_app/Contents/Resources/noVNC-ARD/ard/tests" \
  "$stage_app/Contents/Resources/noVNC-ARD/noVNC/app/locale"
cp Sources/remote-clicker.js "$stage_app/Contents/Resources/noVNC-ARD/remote-clicker.js"
cp Sources/viewer-relay.mjs "$stage_app/Contents/Resources/viewer-relay.mjs"

# --- bundled logout setup ----------------------------------------------------
# Keep the installer next to the helper source it resolves relative to itself,
# so setup still works after the app alone is copied somewhere else:
#   sudo bash ".../Contents/Resources/LogoutSetup/install-logout-helper.sh"
setup_dir="$stage_app/Contents/Resources/LogoutSetup"
mkdir -p "$setup_dir/Sources"
cp install-logout-helper.sh "$setup_dir/install-logout-helper.sh"
cp Sources/rmacdp-logout "$setup_dir/Sources/rmacdp-logout"
chmod 0755 "$setup_dir/install-logout-helper.sh" "$setup_dir/Sources/rmacdp-logout"

# --- bundled lite desktop optimizer ------------------------------------------
lite_dir="$stage_app/Contents/Resources/LiteDesktop"
mkdir -p "$lite_dir"
cp optimize-second-account.sh "$lite_dir/optimize-second-account.sh"
chmod 0755 "$lite_dir/optimize-second-account.sh"

# --- bundled single-prompt quick setup ---------------------------------------
# Lives next to LiteDesktop, LogoutSetup, and Helpers so its sibling lookups
# work from Contents/Resources/QuickSetup/quick-setup.sh.
quick_setup_dir="$stage_app/Contents/Resources/QuickSetup"
mkdir -p "$quick_setup_dir"
cp quick-setup.sh "$quick_setup_dir/quick-setup.sh"
chmod 0755 "$quick_setup_dir/quick-setup.sh"

# --- bundled logout agent ----------------------------------------------------
# Package the standalone agent as-is. It is rebuilt only when it is missing:
# an existing independent agent (and its signing identity) must survive viewer
# rebuilds.
logout_agent_app="$PWD/RmacDP Logout Agent.app"
if [[ ! -d "$logout_agent_app" ]]; then
  bash ./build-logout-agent.sh
fi
[[ -d "$logout_agent_app" ]] || die "missing logout agent: $logout_agent_app"
if [[ Sources/LogoutAgent/main.swift -nt "$logout_agent_app/Contents/MacOS/RmacDP Logout Agent" ]]; then
  die "the logout agent predates Sources/LogoutAgent/main.swift; run bash build-logout-agent.sh first"
fi
# An agent from an older checkout may require the build Mac's OS version.
# In that case build a compatible copy in staging, preserving the original.
if ! "$system_node"; then
  minimum=$(otool -l "$logout_agent_app/Contents/MacOS/RmacDP Logout Agent" | awk '$1 == "minos" {print $2}')
  if ! awk -F. 'NF && ($1 < 13 || ($1 == 13 && $2 <= 5)) {ok=1} END {exit !ok}' <<< "$minimum"; then
    agent_stage="$stage_root/compatible-agent"
    mkdir -p "$agent_stage/Sources"
    cp build-logout-agent.sh signing-identity.sh "$agent_stage/"
    ditto Sources/LogoutAgent "$agent_stage/Sources/LogoutAgent"
    cp Sources/LogoutAgent.entitlements.plist "$agent_stage/Sources/LogoutAgent.entitlements.plist"
    bash "$agent_stage/build-logout-agent.sh"
    logout_agent_app="$agent_stage/RmacDP Logout Agent.app"
  fi
fi
mkdir -p "$stage_app/Contents/Helpers"
ditto "$logout_agent_app" "$stage_app/Contents/Helpers/RmacDP Logout Agent.app"

# --- compile -----------------------------------------------------------------
"$swiftc" -target "$target" -O \
  Sources/DesktopViewer.swift Sources/main.swift \
  -o "$stage_app/Contents/MacOS/$executable_name"

# --- sign (explicit or saved identity; ad-hoc when unconfigured), then verify -
sign_identity=$(rmacdp_resolve_signing_identity)
if [[ "$sign_identity" == '-' ]]; then
  sign_label='ad-hoc'
else
  sign_label=$sign_identity
fi
printf 'signing %s with: %s\n' "$app_name" "$sign_label"
rmacdp_sign_bundle "$sign_identity" "$stage_app" "$PWD/Sources/RmacDP.entitlements.plist"

"$codesign" --verify --deep --strict --verbose=2 "$stage_app"
signed_id=$("$codesign" -dv --verbose=4 "$stage_app" 2>&1 \
  | awk -F= '/^Identifier=/{print $2}')
[[ "$signed_id" == "$bundle_id" ]] \
  || die "signed bundle identifier mismatch: $signed_id"
[[ "$(plutil -extract CFBundleIdentifier raw "$plist")" == "$bundle_id" ]] \
  || die "Info.plist bundle identifier mismatch"

# --- install -----------------------------------------------------------------
rm -rf "$app_path"
ditto "$stage_app" "$app_path"
"$codesign" --verify --deep --strict "$app_path"

rm -rf "$stage_root"
printf 'built %s\n' "$app_path"
