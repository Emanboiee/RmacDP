#!/bin/bash
# Build-time only. No downloads or shell configuration on the user's Mac.
set -euo pipefail
contents=${1:?pass the staged Contents directory}
version=v24.24.0
name="node-$version-darwin-arm64"
digest=a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14
cache="$PWD/dist/deps"
mkdir -p "$cache"
archive="$cache/$name.tar.gz"
tmp=$(mktemp -d "$cache/node.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
if [[ ! -f "$archive" ]]; then
    curl --proto '=https' --proto-redir '=https' -fsSL --retry 2 \
        "https://nodejs.org/dist/$version/$name.tar.gz" -o "$tmp/download"
    echo "$digest  $tmp/download" | shasum -a 256 -c -
    mv "$tmp/download" "$archive"
fi
echo "$digest  $archive" | shasum -a 256 -c -
tar -xzf "$archive" -C "$tmp" "$name/bin/node" "$name/LICENSE"
codesign --verify --strict "$tmp/$name/bin/node"
install -m 755 "$tmp/$name/bin/node" "$contents/MacOS/node"
install -m 644 "$tmp/$name/LICENSE" "$contents/Resources/Node-LICENSE"
