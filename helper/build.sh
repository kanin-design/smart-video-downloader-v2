#!/bin/bash
# Builds, signs and installs "Smart Video Downloader Cookies.app" to ~/Applications.
#
# Signed with your Apple Development certificate when there is one, so the Full
# Disk Access and Keychain permissions you give it survive rebuilds. With an
# ad-hoc signature they have to be given again after every rebuild.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
name="Smart Video Downloader Cookies"
build="$here/build"
app="$build/$name.app"
dest="$HOME/Applications/$name.app"

rm -rf "$app"
mkdir -p "$app/Contents/MacOS"
cp "$here/Info.plist" "$app/Contents/Info.plist"
swiftc -O -swift-version 5 \
  -target "$(uname -m)-apple-macos14.0" \
  -o "$app/Contents/MacOS/CookieReader" \
  "$here/CookieReader.swift" -lsqlite3

identity="$(security find-identity -v -p codesigning | awk '/"Apple Development/ {print $2; exit}')"
if [ -z "$identity" ]; then
  identity="-"
  echo "No Apple Development certificate: signing ad-hoc. Permissions reset on each rebuild."
fi
codesign --force --options runtime --timestamp=none \
  --identifier "design.kanin.smart-video-downloader.cookies" \
  --sign "$identity" "$app"
codesign --verify --strict "$app"

mkdir -p "$HOME/Applications"
rm -rf "$dest"
cp -R "$app" "$dest"
echo "Installed: $dest"
