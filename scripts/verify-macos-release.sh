#!/usr/bin/env bash
# Verify that one native macOS release package is Developer ID-signed,
# notarized, and stapled before it can be published.

set -euo pipefail

RELEASE_DIR="${1:-apps/desktop/release}"
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PRODUCT_NAME="PI-Desktop"
if [[ ! "${APPLE_TEAM_ID:-}" =~ ^[A-Z0-9]{10}$ ]]; then
  echo "error: configure APPLE_TEAM_ID for the release signing identity." >&2
  exit 1
fi
STAPLE_ATTEMPTS="${PI_STAPLER_MAX_ATTEMPTS:-${STAPLE_ATTEMPTS:-6}}"
STAPLE_DELAY_SECONDS="${PI_STAPLER_RETRY_DELAY_SECONDS:-${STAPLE_DELAY_SECONDS:-10}}"

validate_stapled_ticket() {
  local artifact="$1"
  PI_XCRUN_REAL="$(command -v xcrun)" \
  PI_STAPLER_MAX_ATTEMPTS="$STAPLE_ATTEMPTS" \
  PI_STAPLER_RETRY_DELAY_SECONDS="$STAPLE_DELAY_SECONDS" \
    bash "$SCRIPT_DIR/macos-stapler-retry-shim.sh" stapler validate "$artifact"
}

if [[ ! -d "$RELEASE_DIR" ]]; then
  echo "error: release directory does not exist: $RELEASE_DIR" >&2
  exit 1
fi

shopt -s nullglob
APPS=("$RELEASE_DIR"/mac*/"$PRODUCT_NAME".app)
DMGS=("$RELEASE_DIR"/*.dmg)

if [[ "${#APPS[@]}" -ne 1 ]]; then
  echo "error: expected exactly one $PRODUCT_NAME.app under $RELEASE_DIR/mac*/." >&2
  exit 1
fi

if [[ "${#DMGS[@]}" -ne 1 ]]; then
  echo "error: expected exactly one DMG under $RELEASE_DIR/." >&2
  exit 1
fi

APP="${APPS[0]}"
DMG="${DMGS[0]}"
HOST_CORE="$APP/Contents/Resources/bin/pi-desktop-host-core"

echo "==> Inspecting Developer ID signature: $APP"
SIGNATURE_INFO="$(codesign -dv --verbose=4 "$APP" 2>&1)"
printf '%s\n' "$SIGNATURE_INFO"
if ! grep -Fq 'Authority=Developer ID Application: ' <<<"$SIGNATURE_INFO" ||
   ! grep -Fxq "TeamIdentifier=$APPLE_TEAM_ID" <<<"$SIGNATURE_INFO"; then
  echo "error: $APP is not signed by the configured Developer ID team." >&2
  exit 1
fi
if [[ "$SIGNATURE_INFO" != *"flags=0x10000(runtime)"* && "$SIGNATURE_INFO" != *"flags=runtime"* && "$SIGNATURE_INFO" != *"runtime"* ]]; then
  echo "warning: hardened runtime flag not found in codesign -dv output; continuing with --deep --strict."
fi

echo "==> Verifying code-signing integrity: $APP"
codesign --verify --deep --strict --verbose=2 "$APP"

if [[ -f "$HOST_CORE" ]]; then
  echo "==> Verifying host-core sidecar signature: $HOST_CORE"
  codesign --verify --strict --verbose=2 "$HOST_CORE"
else
  echo "error: missing host-core sidecar at $HOST_CORE" >&2
  exit 1
fi

if [[ -d "$APP/Contents/Resources/iagent-bridge" ]]; then
  echo "==> Verifying iAgent bridge architecture, signature, and SHA-256"
  node "$SCRIPT_DIR/../apps/desktop/build/iagent-bridge-after-sign.mjs" "$APP" "$APPLE_TEAM_ID"
fi

echo "==> Assessing Gatekeeper notarization: $APP"
ASSESSMENT="$(spctl --assess --type execute --verbose=4 "$APP" 2>&1)"
printf '%s\n' "$ASSESSMENT"
if [[ "$ASSESSMENT" != *"source=Notarized Developer ID"* ]]; then
  echo "error: Gatekeeper did not recognize $APP as notarized." >&2
  exit 1
fi

echo "==> Validating stapled notarization tickets"
validate_stapled_ticket "$APP"
validate_stapled_ticket "$DMG"

echo "==> macOS release verification passed: $APP and $DMG"
