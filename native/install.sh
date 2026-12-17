#!/bin/bash
# Build and register the Feed Sieve X Apple Foundation Models native host.
#
# Usage:
#   bash native/install.sh                    # build + register for Chrome/Chromium/Edge/Brave
#   bash native/install.sh --chrome-for-testing  # also register for Chrome for Testing (uses sudo)
#   bash native/install.sh --uninstall
#
# Requirements: macOS 26+, Xcode Command Line Tools (swiftc), Apple Intelligence.
set -euo pipefail

HOST_NAME="name.cyyself.feedsieve.applefm"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
BINARY="$SCRIPT_DIR/apple-fm-host"
SOURCE="$SCRIPT_DIR/AppleFMHost.swift"

if [ ! -f "$ROOT/manifest.json" ]; then
  echo "error: manifest.json not found at $ROOT" >&2
  exit 1
fi

INSTALL_CFT=0
if [ "${1:-}" = "--chrome-for-testing" ]; then
  INSTALL_CFT=1
elif [ "${1:-}" = "--uninstall" ]; then
  removed=0
  for dir in \
    "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts" \
    "$HOME/Library/Application Support/Chromium/NativeMessagingHosts" \
    "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts" \
    "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts" \
    "$HOME/Library/Application Support/Vivaldi/NativeMessagingHosts"; do
    if [ -f "$dir/$HOST_NAME.json" ]; then
      rm -f "$dir/$HOST_NAME.json"
      echo "removed $dir/$HOST_NAME.json"
      removed=1
    fi
  done
  if [ -f "/Library/Google/ChromeForTesting/NativeMessagingHosts/$HOST_NAME.json" ]; then
    echo "Chrome for Testing uses the system-level manifest; remove it with:"
    echo "  sudo rm -f /Library/Google/ChromeForTesting/NativeMessagingHosts/$HOST_NAME.json"
  fi
  if [ "$removed" = 0 ]; then
    echo "No user-level native messaging manifest was registered."
  fi
  exit 0
fi

if ! command -v swiftc >/dev/null 2>&1 && ! xcrun --find swiftc >/dev/null 2>&1; then
  echo "error: swiftc not found. Install Xcode Command Line Tools: xcode-select --install" >&2
  exit 1
fi

SWIFTC="swiftc"
if ! command -v swiftc >/dev/null 2>&1; then
  SWIFTC="$(xcrun --find swiftc)"
fi

echo "Building Apple Foundation Models host..."
if ! "$SWIFTC" -O -swift-version 5 -parse-as-library "$SOURCE" -o "$BINARY"; then
  echo >&2
  echo "Build failed. The Apple Foundation Models framework requires macOS 26 or later," >&2
  echo "Xcode / Command Line Tools with the macOS 26 SDK, and a Mac that supports Apple Intelligence." >&2
  exit 1
fi
chmod +x "$BINARY"

EXT_ID="$(python3 - "$ROOT/manifest.json" <<'PY'
import base64, hashlib, json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    manifest = json.load(fh)
key = base64.b64decode(manifest["key"])
digest = hashlib.sha256(key).hexdigest()[:32]
print("".join(chr(ord("a") + int(ch, 16)) for ch in digest))
PY
)"

MANIFEST_JSON="$(python3 - "$HOST_NAME" "$BINARY" "$EXT_ID" <<'PY'
import json, sys
name, binary, ext_id = sys.argv[1], sys.argv[2], sys.argv[3]
print(json.dumps({
    "name": name,
    "description": "Feed Sieve X on-device Apple Foundation Models classifier",
    "path": binary,
    "type": "stdio",
    "allowed_origins": ["chrome-extension://" + ext_id + "/"]
}, indent=2))
PY
)"

registered=""
for dir in \
  "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts" \
  "$HOME/Library/Application Support/Chromium/NativeMessagingHosts" \
  "$HOME/Library/Application Support/Microsoft Edge/NativeMessagingHosts" \
  "$HOME/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts" \
  "$HOME/Library/Application Support/Vivaldi/NativeMessagingHosts"; do
  mkdir -p "$dir"
  printf '%s\n' "$MANIFEST_JSON" > "$dir/$HOST_NAME.json"
  echo "registered $dir/$HOST_NAME.json"
  registered="$registered $dir"
done

if [ "$INSTALL_CFT" = 1 ]; then
  if [ -d "/Library/Google/ChromeForTesting" ] || [ -d "/Applications/Google Chrome for Testing.app" ] || [ -d "$HOME/Library/Application Support/Google/Chrome for Testing" ]; then
    echo "Registering for Chrome for Testing (may ask for your password)..."
    CFT_DIR="/Library/Google/ChromeForTesting/NativeMessagingHosts"
    sudo mkdir -p "$CFT_DIR"
    printf '%s\n' "$MANIFEST_JSON" | sudo tee "$CFT_DIR/$HOST_NAME.json" >/dev/null
    echo "registered $CFT_DIR/$HOST_NAME.json"
  else
    echo "Chrome for Testing not detected; skipped its system-level manifest."
  fi
elif [ -d "/Applications/Google Chrome for Testing.app" ] || [ -d "/Library/Google/ChromeForTesting" ]; then
  echo "Chrome for Testing detected. To use the bridge there too, run: bash native/install.sh --chrome-for-testing"
fi

echo
echo "Done. Feed Sieve X extension ID: $EXT_ID"
echo "Reload the extension in chrome://extensions, then click 'Check again' on the options page."
echo "If Apple Intelligence is off, enable it in System Settings > Apple Intelligence & Siri."
echo "First time using Apple Foundation Models? Run 'sudo fm license' and type YES to accept its license."
