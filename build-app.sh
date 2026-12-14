#!/bin/bash
set -euo pipefail
cd -- "$(dirname -- "$0")"
app="$PWD/RmacDP.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp Sources/Info.plist "$app/Contents/Info.plist"
cp Sources/Icons/RmacDP{Dark,Light}.icns "$app/Contents/Resources/"
ditto Vendor/noVNC-ARD "$app/Contents/Resources/noVNC-ARD"
cp Sources/remote-clicker.js "$app/Contents/Resources/noVNC-ARD/remote-clicker.js"
cp Sources/viewer-relay.mjs "$app/Contents/Resources/viewer-relay.mjs"
/usr/bin/swiftc -O Sources/DesktopViewer.swift Sources/main.swift -o "$app/Contents/MacOS/RmacDP"
/usr/bin/codesign --force --sign - "$app"
