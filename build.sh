#!/bin/sh
set -eu
cd "$(dirname "$0")"
umask 077
if [ "$(uname -s)" != "Darwin" ]; then
  echo "Building the app requires macOS." >&2
  exit 1
fi
if [ -L build ] || [ -L build/Noiee.app ]; then
  echo "Use a local build directory without symlinks." >&2
  exit 1
fi
mkdir -p build
work=$(mktemp -d build/noiee.XXXXXX)
bundle="$work/Noiee.app"
resources="$bundle/Contents/Resources"
mkdir -p "$bundle/Contents/MacOS" "$resources/app"
cp Info.plist "$bundle/Contents/"
cp THIRD-PARTY-NOTICES.txt "$resources/"
cp app/*.js app/*.mjs app/*.css app/index.html "$resources/app/"

# Record the actual Node executable here so a Finder launch needs no shell profile.
# The generated configuration belongs only to the locally built app.
node -e '
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  throw Error("Use Node.js 22.13 or newer.");
}
const netFlag = process.allowedNodeEnvironmentFlags.has("--allow-net");
console.log(JSON.stringify({executable:process.execPath, netFlag}));
' > "$resources/runtime.json"

arch=$(uname -m)
xcrun swiftc -target "$arch-apple-macosx14.0" -parse-as-library -O \
  -framework AppKit -framework WebKit App.swift -o "$bundle/Contents/MacOS/Noiee"
plutil -lint "$bundle/Contents/Info.plist"
if [ -e build/Noiee.app ]; then
  mv build/Noiee.app "$work/Previous.app"
  echo "Previous local build saved in $work/Previous.app"
fi
mv "$bundle" build/Noiee.app
if [ ! -e "$work/Previous.app" ]; then rmdir "$work"; fi
echo "Built build/Noiee.app"
