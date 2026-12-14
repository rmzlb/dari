#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
IOS_APP="$ROOT/ios/App"
APP_DIR="$IOS_APP/App"
PBX="$IOS_APP/App.xcodeproj/project.pbxproj"

if [ ! -d "$APP_DIR" ]; then
  echo "[configure-ios] ios/App not found yet — skipping."
  exit 0
fi

# Load .env.local if present (without overriding explicit env vars)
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

DARI_APP_ID="${DARI_APP_ID:-org.dari.app}"
DARI_APP_NAME="${DARI_APP_NAME:-Dari}"
DEVELOPMENT_TEAM="${DEVELOPMENT_TEAM:-}"
DARI_ENABLE_APNS_ENTITLEMENT="${DARI_ENABLE_APNS_ENTITLEMENT:-0}"
DARI_ENABLE_NSE="${DARI_ENABLE_NSE:-1}"

IOS_VERSION="$(python3 -c "import json; print(json.load(open('$ROOT/package.json')).get('iosRelease',{}).get('version','1.0'))")"
IOS_BUILD="$(python3 -c "import json; print(json.load(open('$ROOT/package.json')).get('iosRelease',{}).get('build',1))")"

echo "[configure-ios] App=$DARI_APP_NAME ($DARI_APP_ID) v$IOS_VERSION ($IOS_BUILD) team=${DEVELOPMENT_TEAM:-none} apns=$DARI_ENABLE_APNS_ENTITLEMENT nse=$DARI_ENABLE_NSE"

# 1. Copy all tracked Swift & Privacy templates (Capacitor 9 SwiftUI lifecycle)
EXTRA_SWIFT_FILES=(
  "DariTheme.swift"
  "DariServerStore.swift"
  "LocalDiscovery.swift"
  "AppLockManager.swift"
  "QRScannerSheet.swift"
  "OnboardingView.swift"
  "NativeSettingsSheet.swift"
  "DemoHomeView.swift"
)
cp "$ROOT/ios-template/App.swift" "$APP_DIR/App.swift"
cp "$ROOT/ios-template/CapacitorView.swift" "$APP_DIR/CapacitorView.swift"
cp "$ROOT/ios-template/AppDelegate.swift" "$APP_DIR/AppDelegate.swift"
cp "$ROOT/ios-template/PrivacyInfo.xcprivacy" "$APP_DIR/PrivacyInfo.xcprivacy"
for f in "${EXTRA_SWIFT_FILES[@]}"; do
  cp "$ROOT/ios-template/$f" "$APP_DIR/$f"
done

# 2. Install 1024px AppIcon and dark obsidian Splash screen
ICON_SRC="$ROOT/assets/icon-1024.png"
ICON_DST="$APP_DIR/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png"
if [ -f "$ICON_SRC" ] && [ -d "$(dirname "$ICON_DST")" ]; then
  cp "$ICON_SRC" "$ICON_DST"
fi

SPLASH_SRC="$ROOT/assets/splash-2732.png"
SPLASH_DIR="$APP_DIR/Assets.xcassets/Splash.imageset"
if [ -f "$SPLASH_SRC" ] && [ -d "$SPLASH_DIR" ]; then
  cp "$SPLASH_SRC" "$SPLASH_DIR/splash-2732x2732.png"
  cp "$SPLASH_SRC" "$SPLASH_DIR/splash-2732x2732-1.png"
  cp "$SPLASH_SRC" "$SPLASH_DIR/splash-2732x2732-2.png"
fi

# 3. Configure Info.plist cleanly via plistlib (2026 App Store Review Guidelines compliant)
python3 - "$APP_DIR/Info.plist" "$DARI_APP_NAME" "$DARI_APP_ID" << 'PY'
import plistlib, pathlib, sys

plist_path = pathlib.Path(sys.argv[1])
app_name = sys.argv[2]
app_id = sys.argv[3]
with plist_path.open("rb") as f:
    data = plistlib.load(f)

data.pop("DariServerHost", None)
data["CFBundleDisplayName"] = app_name
data["UIStatusBarStyle"] = "UIStatusBarStyleLightContent"
data["UIViewControllerBasedStatusBarAppearance"] = False
data["ITSAppUsesNonExemptEncryption"] = False
data["NSFaceIDUsageDescription"] = "Verrouille l’accès à vos caméras et aux commandes de votre maison avec Face ID."
data["NSCameraUsageDescription"] = "Scanne le QR code affiché dans votre interface web Dari pour connecter votre serveur."
data["NSLocalNetworkUsageDescription"] = "Détecte automatiquement votre serveur Dari sur votre réseau Wi-Fi local."
data["NSBonjourServices"] = ["_dari._tcp", "_http._tcp"]
data["NSAppTransportSecurity"] = {"NSAllowsLocalNetworking": True}
data["CFBundleLocalizations"] = ["fr", "en"]
data["UIBackgroundModes"] = ["remote-notification"]
data["CFBundleURLTypes"] = [
    {
        "CFBundleTypeRole": "Editor",
        "CFBundleURLName": app_id,
        "CFBundleURLSchemes": ["dari"],
    }
]

with plist_path.open("wb") as f:
    plistlib.dump(data, f, fmt=plistlib.FMT_XML, sort_keys=False)
PY

# 4. Dark background (#0c0c0d) in LaunchScreen.storyboard so there is zero white flash
python3 - "$APP_DIR/Base.lproj/LaunchScreen.storyboard" << 'PY'
import sys, pathlib, re

launch_sb = pathlib.Path(sys.argv[1])
if launch_sb.exists():
    txt = launch_sb.read_text()
    txt = re.sub(
        r'systemColor="systemBackgroundColor"',
        'red="0.047" green="0.047" blue="0.051" alpha="1" colorSpace="custom" customColorSpace="sRGB"',
        txt,
    )
    launch_sb.write_text(txt)
PY

# 5. Write App.entitlements if APNs enabled
ENT_PATH="$APP_DIR/App.entitlements"
if [ "$DARI_ENABLE_APNS_ENTITLEMENT" = "1" ]; then
  cat > "$ENT_PATH" << 'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>aps-environment</key>
	<string>development</string>
</dict>
</plist>
EOF
else
  rm -f "$ENT_PATH"
fi

# 6. Prepare DariNotificationService (UNNotificationServiceExtension for Rich Push photos)
NSE_DIR="$IOS_APP/DariNotificationService"
if [ "$DARI_ENABLE_NSE" = "1" ]; then
  mkdir -p "$NSE_DIR"
  cp "$ROOT/ios-template/NotificationService.swift" "$NSE_DIR/NotificationService.swift"
  cp "$ROOT/ios-template/PrivacyInfo.xcprivacy" "$NSE_DIR/PrivacyInfo.xcprivacy"
  cat > "$NSE_DIR/Info.plist" << 'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDevelopmentRegion</key>
	<string>$(DEVELOPMENT_LANGUAGE)</string>
	<key>CFBundleDisplayName</key>
	<string>DariNotificationService</string>
	<key>CFBundleExecutable</key>
	<string>$(EXECUTABLE_NAME)</string>
	<key>CFBundleIdentifier</key>
	<string>$(PRODUCT_BUNDLE_IDENTIFIER)</string>
	<key>CFBundleInfoDictionaryVersion</key>
	<string>6.0</string>
	<key>CFBundleName</key>
	<string>$(PRODUCT_NAME)</string>
	<key>CFBundlePackageType</key>
	<string>$(PRODUCT_BUNDLE_PACKAGE_TYPE)</string>
	<key>CFBundleShortVersionString</key>
	<string>$(MARKETING_VERSION)</string>
	<key>CFBundleVersion</key>
	<string>$(CURRENT_PROJECT_VERSION)</string>
	<key>NSExtension</key>
	<dict>
		<key>NSExtensionPointIdentifier</key>
		<string>com.apple.usernotifications.service</string>
		<key>NSExtensionPrincipalClass</key>
		<string>$(PRODUCT_MODULE_NAME).NotificationService</string>
	</dict>
</dict>
</plist>
EOF
fi

# 7. Patch project.pbxproj idempotently
python3 - "$PBX" "$DARI_APP_ID" "$DEVELOPMENT_TEAM" "$IOS_VERSION" "$IOS_BUILD" "$DARI_ENABLE_APNS_ENTITLEMENT" "$DARI_ENABLE_NSE" << 'PY'
import sys, pathlib, re

pbx_path = pathlib.Path(sys.argv[1])
app_id, team, version, build, enable_apns, enable_nse = sys.argv[2:8]
txt = pbx_path.read_text()

# Register additional native SwiftUI source files into App target
extra_swift = [
    ("DariTheme.swift",           "DA1100030000000000000001", "DA1100030000000000000002"),
    ("DariServerStore.swift",     "DA1100030000000000000003", "DA1100030000000000000004"),
    ("LocalDiscovery.swift",      "DA1100030000000000000005", "DA1100030000000000000006"),
    ("AppLockManager.swift",      "DA1100030000000000000007", "DA1100030000000000000008"),
    ("QRScannerSheet.swift",      "DA110003000000000000000F", "DA1100030000000000000010"),
    ("OnboardingView.swift",      "DA1100030000000000000009", "DA110003000000000000000A"),
    ("NativeSettingsSheet.swift", "DA110003000000000000000B", "DA110003000000000000000C"),
    ("DemoHomeView.swift",        "DA110003000000000000000D", "DA110003000000000000000E"),
]
for fname, ref_id, build_id in extra_swift:
    if ref_id not in txt:
        txt = txt.replace(
            "/* Begin PBXBuildFile section */\n",
            f"/* Begin PBXBuildFile section */\n\t\t{build_id} /* {fname} in Sources */ = {{isa = PBXBuildFile; fileRef = {ref_id} /* {fname} */; }};\n",
            1,
        )
        txt = txt.replace(
            "/* Begin PBXFileReference section */\n",
            f"/* Begin PBXFileReference section */\n\t\t{ref_id} /* {fname} */ = {{isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = {fname}; sourceTree = \"<group>\"; }};\n",
            1,
        )
        txt = re.sub(
            r'(\/\* CapacitorView\.swift \*\/,\n)',
            rf'\1\t\t\t\t{ref_id} /* {fname} */,\n',
            txt,
            count=1,
        )
        txt = re.sub(
            r'(\/\* CapacitorView\.swift in Sources \*\/,\n)',
            rf'\1\t\t\t\t{build_id} /* {fname} in Sources */,\n',
            txt,
            count=1,
        )

PRIV_REF_ID   = "DA1100010000000000000003"
PRIV_BUILD_ID = "DA1100010000000000000004"

# Ensure PrivacyInfo.xcprivacy is wired into App target
if PRIV_REF_ID not in txt:
    txt = txt.replace(
        "/* Begin PBXBuildFile section */\n",
        f"/* Begin PBXBuildFile section */\n\t\t{PRIV_BUILD_ID} /* PrivacyInfo.xcprivacy in Resources */ = {{isa = PBXBuildFile; fileRef = {PRIV_REF_ID} /* PrivacyInfo.xcprivacy */; }};\n",
        1,
    )
    txt = txt.replace(
        "/* Begin PBXFileReference section */\n",
        f"/* Begin PBXFileReference section */\n\t\t{PRIV_REF_ID} /* PrivacyInfo.xcprivacy */ = {{isa = PBXFileReference; lastKnownFileType = text.xml; path = PrivacyInfo.xcprivacy; sourceTree = \"<group>\"; }};\n",
        1,
    )
    txt = re.sub(
        r'(\/\* Info\.plist \*\/,\n)',
        rf'\1\t\t\t\t{PRIV_REF_ID} /* PrivacyInfo.xcprivacy */,\n',
        txt,
        count=1,
    )
    txt = re.sub(
        r'(\/\* capacitor\.config\.json in Resources \*\/,\n)',
        rf'\1\t\t\t\t{PRIV_BUILD_ID} /* PrivacyInfo.xcprivacy in Resources */,\n',
        txt,
        count=1,
    )

# Wire DariNotificationService UNNotificationServiceExtension target (idempotent)
NSE_SWIFT_REF        = "DA1100020000000000000001"
NSE_SWIFT_BUILD      = "DA1100020000000000000002"
NSE_PLIST_REF        = "DA1100020000000000000003"
NSE_PROD_REF         = "DA1100020000000000000004"
NSE_EMBED_BUILD      = "DA1100020000000000000005"
NSE_GROUP            = "DA1100020000000000000006"
NSE_SOURCES_PHASE    = "DA1100020000000000000007"
NSE_FRAMEWORKS_PHASE = "DA1100020000000000000008"
NSE_RESOURCES_PHASE  = "DA1100020000000000000009"
NSE_EMBED_PHASE      = "DA110002000000000000000A"
NSE_TARGET           = "DA110002000000000000000B"
NSE_CONFIG_LIST      = "DA110002000000000000000C"
NSE_DEBUG_CFG        = "DA110002000000000000000D"
NSE_RELEASE_CFG      = "DA110002000000000000000E"
NSE_PROXY            = "DA110002000000000000000F"
NSE_DEP              = "DA1100020000000000000010"
NSE_PRIV_REF         = "DA1100020000000000000011"
NSE_PRIV_BUILD       = "DA1100020000000000000012"

nse_bundle_id = f"{app_id}.NotificationService"

if enable_nse == "1" and NSE_TARGET not in txt:
    txt = txt.replace(
        "/* Begin PBXBuildFile section */\n",
        "/* Begin PBXBuildFile section */\n"
        f"\t\t{NSE_SWIFT_BUILD} /* NotificationService.swift in Sources */ = {{isa = PBXBuildFile; fileRef = {NSE_SWIFT_REF} /* NotificationService.swift */; }};\n"
        f"\t\t{NSE_PRIV_BUILD} /* PrivacyInfo.xcprivacy in Resources */ = {{isa = PBXBuildFile; fileRef = {NSE_PRIV_REF} /* PrivacyInfo.xcprivacy */; }};\n"
        f"\t\t{NSE_EMBED_BUILD} /* DariNotificationService.appex in Embed Foundation Extensions */ = {{isa = PBXBuildFile; fileRef = {NSE_PROD_REF} /* DariNotificationService.appex */; settings = {{ATTRIBUTES = (RemoveHeadersOnCopy, ); }}; }};\n",
        1,
    )

    txt = txt.replace(
        "/* Begin PBXFileReference section */\n",
        "/* Begin PBXFileReference section */\n"
        f"\t\t{NSE_SWIFT_REF} /* NotificationService.swift */ = {{isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = NotificationService.swift; sourceTree = \"<group>\"; }};\n"
        f"\t\t{NSE_PLIST_REF} /* Info.plist */ = {{isa = PBXFileReference; lastKnownFileType = text.plist.xml; path = Info.plist; sourceTree = \"<group>\"; }};\n"
        f"\t\t{NSE_PRIV_REF} /* PrivacyInfo.xcprivacy */ = {{isa = PBXFileReference; lastKnownFileType = text.xml; path = PrivacyInfo.xcprivacy; sourceTree = \"<group>\"; }};\n"
        f"\t\t{NSE_PROD_REF} /* DariNotificationService.appex */ = {{isa = PBXFileReference; explicitFileType = \"wrapper.app-extension\"; includeInIndex = 0; path = DariNotificationService.appex; sourceTree = BUILT_PRODUCTS_DIR; }};\n",
        1,
    )

    proxy_section = (
        "/* Begin PBXContainerItemProxy section */\n"
        f"\t\t{NSE_PROXY} /* PBXContainerItemProxy */ = {{\n"
        "\t\t\tisa = PBXContainerItemProxy;\n"
        "\t\t\tcontainerPortal = 504EC2FC1FED79650016851F /* Project object */;\n"
        "\t\t\tproxyType = 1;\n"
        f"\t\t\tremoteGlobalIDString = {NSE_TARGET};\n"
        "\t\t\tremoteInfo = DariNotificationService;\n"
        "\t\t};\n"
        "/* End PBXContainerItemProxy section */\n\n"
        "/* Begin PBXCopyFilesBuildPhase section */\n"
        f"\t\t{NSE_EMBED_PHASE} /* Embed Foundation Extensions */ = {{\n"
        "\t\t\tisa = PBXCopyFilesBuildPhase;\n"
        "\t\t\tbuildActionMask = 2147483647;\n"
        "\t\t\tdstPath = \"\";\n"
        "\t\t\tdstSubfolderSpec = 13;\n"
        "\t\t\tfiles = (\n"
        f"\t\t\t\t{NSE_EMBED_BUILD} /* DariNotificationService.appex in Embed Foundation Extensions */,\n"
        "\t\t\t);\n"
        "\t\t\tname = \"Embed Foundation Extensions\";\n"
        "\t\t\trunOnlyForDeploymentPostprocessing = 0;\n"
        "\t\t};\n"
        "/* End PBXCopyFilesBuildPhase section */\n\n"
    )
    txt = txt.replace(
        "/* Begin PBXFrameworksBuildPhase section */\n",
        proxy_section + "/* Begin PBXFrameworksBuildPhase section */\n",
        1,
    )

    txt = txt.replace(
        "/* End PBXFrameworksBuildPhase section */\n",
        f"\t\t{NSE_FRAMEWORKS_PHASE} /* Frameworks */ = {{\n"
        "\t\t\tisa = PBXFrameworksBuildPhase;\n"
        "\t\t\tbuildActionMask = 2147483647;\n"
        "\t\t\tfiles = (\n"
        "\t\t\t);\n"
        "\t\t\trunOnlyForDeploymentPostprocessing = 0;\n"
        "\t\t};\n"
        "/* End PBXFrameworksBuildPhase section */\n",
        1,
    )

    txt = txt.replace(
        "504EC3061FED79650016851F /* App */,\n",
        f"504EC3061FED79650016851F /* App */,\n\t\t\t\t{NSE_GROUP} /* DariNotificationService */,\n",
        1,
    )
    txt = txt.replace(
        "504EC3041FED79650016851F /* App.app */,\n",
        f"504EC3041FED79650016851F /* App.app */,\n\t\t\t\t{NSE_PROD_REF} /* DariNotificationService.appex */,\n",
        1,
    )
    txt = txt.replace(
        "/* End PBXGroup section */\n",
        f"\t\t{NSE_GROUP} /* DariNotificationService */ = {{\n"
        "\t\t\tisa = PBXGroup;\n"
        "\t\t\tchildren = (\n"
        f"\t\t\t\t{NSE_SWIFT_REF} /* NotificationService.swift */,\n"
        f"\t\t\t\t{NSE_PLIST_REF} /* Info.plist */,\n"
        f"\t\t\t\t{NSE_PRIV_REF} /* PrivacyInfo.xcprivacy */,\n"
        "\t\t\t);\n"
        "\t\t\tpath = DariNotificationService;\n"
        "\t\t\tsourceTree = \"<group>\";\n"
        "\t\t};\n"
        "/* End PBXGroup section */\n",
        1,
    )

    txt = txt.replace(
        "504EC3021FED79650016851F /* Resources */,\n",
        f"504EC3021FED79650016851F /* Resources */,\n\t\t\t\t{NSE_EMBED_PHASE} /* Embed Foundation Extensions */,\n",
        1,
    )
    txt = txt.replace(
        "\t\t\tdependencies = (\n\t\t\t);\n",
        f"\t\t\tdependencies = (\n\t\t\t\t{NSE_DEP} /* PBXTargetDependency */,\n\t\t\t);\n",
        1,
    )
    txt = txt.replace(
        "/* End PBXNativeTarget section */\n",
        f"\t\t{NSE_TARGET} /* DariNotificationService */ = {{\n"
        "\t\t\tisa = PBXNativeTarget;\n"
        f"\t\t\tbuildConfigurationList = {NSE_CONFIG_LIST} /* Build configuration list for PBXNativeTarget \"DariNotificationService\" */;\n"
        "\t\t\tbuildPhases = (\n"
        f"\t\t\t\t{NSE_SOURCES_PHASE} /* Sources */,\n"
        f"\t\t\t\t{NSE_FRAMEWORKS_PHASE} /* Frameworks */,\n"
        f"\t\t\t\t{NSE_RESOURCES_PHASE} /* Resources */,\n"
        "\t\t\t);\n"
        "\t\t\tbuildRules = (\n"
        "\t\t\t);\n"
        "\t\t\tdependencies = (\n"
        "\t\t\t);\n"
        "\t\t\tname = DariNotificationService;\n"
        "\t\t\tproductName = DariNotificationService;\n"
        f"\t\t\tproductReference = {NSE_PROD_REF} /* DariNotificationService.appex */;\n"
        "\t\t\tproductType = \"com.apple.product-type.app-extension\";\n"
        "\t\t};\n"
        "/* End PBXNativeTarget section */\n",
        1,
    )

    txt = txt.replace(
        "\t\t\t\tTargetAttributes = {\n",
        "\t\t\t\tTargetAttributes = {\n"
        f"\t\t\t\t\t{NSE_TARGET} = {{\n"
        "\t\t\t\t\t\tCreatedOnToolsVersion = 15.0;\n"
        "\t\t\t\t\t\tProvisioningStyle = Automatic;\n"
        "\t\t\t\t\t};\n",
        1,
    )
    txt = txt.replace(
        "\t\t\ttargets = (\n\t\t\t\t504EC3031FED79650016851F /* App */,\n",
        f"\t\t\ttargets = (\n\t\t\t\t504EC3031FED79650016851F /* App */,\n\t\t\t\t{NSE_TARGET} /* DariNotificationService */,\n",
        1,
    )

    txt = txt.replace(
        "/* End PBXResourcesBuildPhase section */\n",
        f"\t\t{NSE_RESOURCES_PHASE} /* Resources */ = {{\n"
        "\t\t\tisa = PBXResourcesBuildPhase;\n"
        "\t\t\tbuildActionMask = 2147483647;\n"
        "\t\t\tfiles = (\n"
        f"\t\t\t\t{NSE_PRIV_BUILD} /* PrivacyInfo.xcprivacy in Resources */,\n"
        "\t\t\t);\n"
        "\t\t\trunOnlyForDeploymentPostprocessing = 0;\n"
        "\t\t};\n"
        "/* End PBXResourcesBuildPhase section */\n",
        1,
    )
    txt = txt.replace(
        "/* End PBXSourcesBuildPhase section */\n",
        f"\t\t{NSE_SOURCES_PHASE} /* Sources */ = {{\n"
        "\t\t\tisa = PBXSourcesBuildPhase;\n"
        "\t\t\tbuildActionMask = 2147483647;\n"
        "\t\t\tfiles = (\n"
        f"\t\t\t\t{NSE_SWIFT_BUILD} /* NotificationService.swift in Sources */,\n"
        "\t\t\t);\n"
        "\t\t\trunOnlyForDeploymentPostprocessing = 0;\n"
        "\t\t};\n"
        "/* End PBXSourcesBuildPhase section */\n",
        1,
    )

    dep_section = (
        "/* Begin PBXTargetDependency section */\n"
        f"\t\t{NSE_DEP} /* PBXTargetDependency */ = {{\n"
        "\t\t\tisa = PBXTargetDependency;\n"
        f"\t\t\ttarget = {NSE_TARGET} /* DariNotificationService */;\n"
        f"\t\t\ttargetProxy = {NSE_PROXY} /* PBXContainerItemProxy */;\n"
        "\t\t};\n"
        "/* End PBXTargetDependency section */\n\n"
    )
    txt = txt.replace(
        "/* Begin PBXVariantGroup section */\n",
        dep_section + "/* Begin PBXVariantGroup section */\n",
        1,
    )

    team_line = f"\t\t\t\tDEVELOPMENT_TEAM = {team};\n" if team else ""
    def make_nse_cfg(cfg_id: str, name: str, is_debug: bool) -> str:
        swift_cond = "DEBUG" if is_debug else '""'
        return (
            f"\t\t{cfg_id} /* {name} */ = {{\n"
            "\t\t\tisa = XCBuildConfiguration;\n"
            "\t\t\tbuildSettings = {\n"
            "\t\t\t\tAPPLICATION_EXTENSION_API_ONLY = YES;\n"
            "\t\t\t\tCODE_SIGN_STYLE = Automatic;\n"
            f"\t\t\t\tCURRENT_PROJECT_VERSION = {build};\n"
            f"{team_line}"
            "\t\t\t\tGENERATE_INFOPLIST_FILE = NO;\n"
            "\t\t\t\tINFOPLIST_FILE = DariNotificationService/Info.plist;\n"
            "\t\t\t\tIPHONEOS_DEPLOYMENT_TARGET = 16.0;\n"
            "\t\t\t\tLD_RUNPATH_SEARCH_PATHS = (\n"
            "\t\t\t\t\t\"$(inherited)\",\n"
            "\t\t\t\t\t\"@executable_path/Frameworks\",\n"
            "\t\t\t\t\t\"@executable_path/../../Frameworks\",\n"
            "\t\t\t\t);\n"
            f"\t\t\t\tMARKETING_VERSION = {version};\n"
            f"\t\t\t\tPRODUCT_BUNDLE_IDENTIFIER = {nse_bundle_id};\n"
            "\t\t\t\tPRODUCT_NAME = \"$(TARGET_NAME)\";\n"
            "\t\t\t\tSKIP_INSTALL = YES;\n"
            f"\t\t\t\tSWIFT_ACTIVE_COMPILATION_CONDITIONS = {swift_cond};\n"
            "\t\t\t\tSWIFT_VERSION = 5.0;\n"
            "\t\t\t\tTARGETED_DEVICE_FAMILY = \"1,2\";\n"
            "\t\t\t};\n"
            f"\t\t\tname = {name};\n"
            "\t\t};\n"
        )

    txt = txt.replace(
        "/* End XCBuildConfiguration section */\n",
        make_nse_cfg(NSE_DEBUG_CFG, "Debug", True)
        + make_nse_cfg(NSE_RELEASE_CFG, "Release", False)
        + "/* End XCBuildConfiguration section */\n",
        1,
    )

    txt = txt.replace(
        "/* End XCConfigurationList section */\n",
        f"\t\t{NSE_CONFIG_LIST} /* Build configuration list for PBXNativeTarget \"DariNotificationService\" */ = {{\n"
        "\t\t\tisa = XCConfigurationList;\n"
        "\t\t\tbuildConfigurations = (\n"
        f"\t\t\t\t{NSE_DEBUG_CFG} /* Debug */,\n"
        f"\t\t\t\t{NSE_RELEASE_CFG} /* Release */,\n"
        "\t\t\t);\n"
        "\t\t\tdefaultConfigurationIsVisible = 0;\n"
        "\t\t\tdefaultConfigurationName = Release;\n"
        "\t\t};\n"
        "/* End XCConfigurationList section */\n",
        1,
    )

def patch_cfg_block(src: str, cfg_id: str, settings: dict[str, str | None]) -> str:
    pat = re.compile(rf'(\t\t{re.escape(cfg_id)} /\* [^*]+ \*/ = \{{\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = \{{\n)(.*?)(\t\t\t\}};\n)', re.S)
    def repl(m):
        head, body, tail = m.group(1), m.group(2), m.group(3)
        for k, v in settings.items():
            key_pat = re.compile(rf'^\t\t\t\t{re.escape(k)} = [^;]+;\n', re.M)
            if v is None:
                body = key_pat.sub("", body)
            elif key_pat.search(body):
                body = key_pat.sub(f"\t\t\t\t{k} = {v};\n", body)
            else:
                body += f"\t\t\t\t{k} = {v};\n"
        return head + body + tail
    return pat.sub(repl, src, count=1)

app_settings = {
    "PRODUCT_BUNDLE_IDENTIFIER": app_id,
    "MARKETING_VERSION": version,
    "CURRENT_PROJECT_VERSION": build,
    "CODE_SIGN_STYLE": "Automatic",
    "DEVELOPMENT_TEAM": team if team else None,
    "CODE_SIGN_ENTITLEMENTS": "App/App.entitlements" if enable_apns == "1" else None,
}
txt = patch_cfg_block(txt, "504EC3171FED79650016851F", app_settings)
txt = patch_cfg_block(txt, "504EC3181FED79650016851F", app_settings)

if enable_nse == "1":
    nse_settings = {
        "PRODUCT_BUNDLE_IDENTIFIER": nse_bundle_id,
        "MARKETING_VERSION": version,
        "CURRENT_PROJECT_VERSION": build,
        "CODE_SIGN_STYLE": "Automatic",
        "DEVELOPMENT_TEAM": team if team else None,
    }
    txt = patch_cfg_block(txt, NSE_DEBUG_CFG, nse_settings)
    txt = patch_cfg_block(txt, NSE_RELEASE_CFG, nse_settings)

pbx_path.write_text(txt)
print("[configure-ios] Updated project.pbxproj cleanly.")
PY

echo "[configure-ios] Done."
