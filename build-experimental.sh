#!/bin/bash
# Build "RmacDP Experimental.app" from a clean staging directory.
#
# This script never modifies or deletes the stable RmacDP.app and never touches
# build-app.sh. The experimental bundle is staged, signed (ad-hoc unless a
# signing identity is configured) and strictly verified before it is installed
# next to the stable app.
#
# Stable baseline recorded 2026-12-12 (compare any time with --baseline):
#   executable sha256          5ec44f8ff37e5200a12a1eb431dcd9bc6d66ec8e1e4913d93e886e658e04a424
#   resources manifest sha256  017d646caf3065f0ff30f6ab05e31346159dc5ed9174fb6a9af206647fee5b60

set -euo pipefail
cd -- "$(dirname -- "$0")"

# shellcheck source=signing-identity.sh
source ./signing-identity.sh

swiftc=${RMACDP_SWIFTC:-/usr/bin/swiftc}
codesign=${RMACDP_CODESIGN:-/usr/bin/codesign}

readonly app_name="RmacDP Experimental"
readonly app_path="$PWD/$app_name.app"
readonly stable_app="$PWD/RmacDP.app"
readonly stage_root="$PWD/.build-experimental"
readonly stage_app="$stage_root/$app_name.app"
readonly bundle_id="local.rmacdp.experimental"
readonly executable_name="$app_name"

readonly stable_executable_sha256="5ec44f8ff37e5200a12a1eb431dcd9bc6d66ec8e1e4913d93e886e658e04a424"
readonly stable_resources_sha256="017d646caf3065f0ff30f6ab05e31346159dc5ed9174fb6a9af206647fee5b60"

die() { printf 'error: %s\n' "$*" >&2; exit 1; }

resources_manifest_hash() {
  local app="$1"
  ( cd "$app/Contents/Resources" \
      && find . -type f -print0 \
      | LC_ALL=C sort -z \
      | xargs -0 shasum -a 256 \
      | shasum -a 256 ) \
    | awk '{print $1}'
}

check_baseline() {
  [[ -d "$stable_app" ]] || die "stable app not found: $stable_app"
  local exe res
  exe=$(shasum -a 256 "$stable_app/Contents/MacOS/RmacDP" | awk '{print $1}')
  res=$(resources_manifest_hash "$stable_app")
  printf 'stable executable sha256: %s\n' "$exe"
  printf 'stable resources  sha256: %s\n' "$res"
  [[ "$exe" == "$stable_executable_sha256" ]] \
    || printf 'note: executable differs from the recorded baseline\n'
  [[ "$res" == "$stable_resources_sha256" ]] \
    || printf 'note: resources differ from the recorded baseline\n'
}

if [[ "${1:-}" == "--baseline" ]]; then
  check_baseline
  exit 0
fi
[[ $# -eq 0 ]] || die "usage: $0 [--baseline]"

# Hard guard: the install target must never be the stable bundle.
[[ "$app_path" != "$stable_app" ]] || die "refusing to build over the stable app"
[[ "$app_path" == *" Experimental.app" ]] || die "unexpected install target: $app_path"

for f in Sources/Info.plist Sources/DesktopViewer.swift Sources/main.swift \
         Sources/remote-clicker.js Sources/viewer-relay.mjs \
         install-logout-helper.sh Sources/rmacdp-logout; do
  [[ -f "$f" ]] || die "missing source file: $f"
done
[[ -d Vendor/noVNC-ARD ]] || die "missing vendor directory: Vendor/noVNC-ARD"

# --- clean stage -------------------------------------------------------------
rm -rf "$stage_root"
mkdir -p "$stage_app/Contents/MacOS" "$stage_app/Contents/Resources"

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
ae_desc="RmacDP Experimental uses System Events to request a normal macOS logout when you close the remote desktop."
if plutil -extract NSAppleEventsUsageDescription raw "$plist" >/dev/null 2>&1; then
  plutil -replace NSAppleEventsUsageDescription -string "$ae_desc" "$plist"
else
  plutil -insert NSAppleEventsUsageDescription -string "$ae_desc" "$plist"
fi
plutil -lint "$plist" >/dev/null

# --- resources (same set as build-app.sh, all current vendor files) ----------
cp Sources/Icons/RmacDP{Dark,Light}.icns "$stage_app/Contents/Resources/"
ditto Vendor/noVNC-ARD "$stage_app/Contents/Resources/noVNC-ARD"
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
mkdir -p "$stage_app/Contents/Helpers"
ditto "$logout_agent_app" "$stage_app/Contents/Helpers/RmacDP Logout Agent.app"

# --- compile -----------------------------------------------------------------
"$swiftc" -O -D RMACDP_EXPERIMENTAL \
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
"$codesign" --force --sign "$sign_identity" "$stage_app"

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
