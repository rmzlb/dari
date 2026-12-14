#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
IOS_APP="$ROOT/ios/App"
MODE="${1:---build}"

if [ -f "$ROOT/.env.local" ]; then
  while IFS='=' read -r k v; do
    k="$(printf '%s' "$k" | tr -d '[:space:]')"
    case "$k" in ""|\#*) continue ;; esac
    v="${v#\"}" ; v="${v%\"}" ; v="${v#\'}" ; v="${v%\'}"
    if [ -z "${!k+x}" ]; then
      export "$k=$v"
    fi
  done < "$ROOT/.env.local"
fi

TEAM="${DEVELOPMENT_TEAM:-}"
APP_ID="${DARI_APP_ID:-org.dari.app}"
BUILD_DIR="$ROOT/build"
mkdir -p "$BUILD_DIR"

if [ ! -d "$IOS_APP/App.xcodeproj" ]; then
  echo "[build-ios] Adding iOS platform first..."
  (cd "$ROOT" && npx cap add ios)
fi

(cd "$ROOT" && npx cap sync ios)

SIGN_ARGS=()
if [ -n "$TEAM" ]; then
  SIGN_ARGS+=("DEVELOPMENT_TEAM=$TEAM")
  if [ -n "${APPLE_API_KEY_PATH:-}" ] && [ -n "${APPLE_API_KEY:-}" ] && [ -n "${APPLE_API_ISSUER:-}" ]; then
    SIGN_ARGS+=(
      "-allowProvisioningUpdates"
      "-authenticationKeyPath" "$APPLE_API_KEY_PATH"
      "-authenticationKeyID" "$APPLE_API_KEY"
      "-authenticationKeyIssuerID" "$APPLE_API_ISSUER"
    )
  elif [ "${DARI_ENABLE_APNS_ENTITLEMENT:-0}" = "1" ]; then
    SIGN_ARGS+=("-allowProvisioningUpdates")
  fi
fi

case "$MODE" in
  --install)
    DEVICE_ID="${DARI_IOS_DEVICE_ID:-}"
    if [ -z "$DEVICE_ID" ]; then
      DEVICE_ID="$(xcrun devicectl list devices 2>/dev/null | awk '/available \(paired\)/ && /iPhone/ {for(i=1;i<=NF;i++) if ($i ~ /^[0-9A-Fa-f-]+$/ && length($i) >= 24) {print $i; exit}}')"
    fi
    if [ -z "$DEVICE_ID" ]; then
      echo "[build-ios] ERROR: No paired physical iPhone found. Plug in your iPhone and unlock it."
      exit 1
    fi
    echo "[build-ios] Building for physical iPhone ($DEVICE_ID)..."
    xcodebuild \
      -project "$IOS_APP/App.xcodeproj" \
      -scheme App \
      -configuration Debug \
      -destination "generic/platform=iOS" \
      -derivedDataPath "$BUILD_DIR/DerivedData" \
      ${SIGN_ARGS[@]+"${SIGN_ARGS[@]}"} \
      build
    APP_BUNDLE="$BUILD_DIR/DerivedData/Build/Products/Debug-iphoneos/App.app"
    echo "[build-ios] Installing $APP_BUNDLE onto $DEVICE_ID..."
    xcrun devicectl device install app --device "$DEVICE_ID" "$APP_BUNDLE"
    echo "[build-ios] Launching $APP_ID on $DEVICE_ID..."
    xcrun devicectl device process launch --device "$DEVICE_ID" "$APP_ID" || true
    echo "[build-ios] Installed and launched on $DEVICE_ID!"
    ;;
  --archive)
    echo "[build-ios] Archiving Release .xcarchive..."
    ARCHIVE_PATH="$BUILD_DIR/Dari.xcarchive"
    rm -rf "$ARCHIVE_PATH"
    xcodebuild \
      -project "$IOS_APP/App.xcodeproj" \
      -scheme App \
      -configuration Release \
      -destination "generic/platform=iOS" \
      -archivePath "$ARCHIVE_PATH" \
      ${SIGN_ARGS[@]+"${SIGN_ARGS[@]}"} \
      archive
    echo "[build-ios] Archive created at $ARCHIVE_PATH"
    ;;
  *)
    echo "[build-ios] Building Simulator verification build..."
    xcodebuild \
      -project "$IOS_APP/App.xcodeproj" \
      -scheme App \
      -configuration Debug \
      -destination "generic/platform=iOS Simulator" \
      -derivedDataPath "$BUILD_DIR/SimDerivedData" \
      CODE_SIGNING_ALLOWED=NO \
      build
    echo "[build-ios] Simulator build succeeded!"
    ;;
esac
