#!/usr/bin/env bash
set -euo pipefail
qa_dir="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$qa_dir/../../.." && pwd)"
sdk="${1:?Choose iphonesimulator or iphoneos}"
stage_name="${2:?New staging directory name required}"
case "$sdk" in
  iphonesimulator)
    destination='generic/platform=iOS Simulator'
    signing=(CODE_SIGNING_ALLOWED=NO)
    ;;
  iphoneos)
    destination='generic/platform=iOS'
    team="${APPLE_TEAM_ID:?Set APPLE_TEAM_ID for the isolated QA app}"
    [[ "$team" =~ ^[A-Z0-9]{10}$ ]]
    signing=(-allowProvisioningUpdates CODE_SIGN_STYLE=Automatic "DEVELOPMENT_TEAM=$team")
    ;;
  *) exit 2 ;;
esac
export TP_RN_NODE="${TP_RN_NODE:-$repo/.tooling/node_modules/.bin/node}"
export PATH="$(dirname "$TP_RN_NODE"):$PATH"
[[ "$("$TP_RN_NODE" --version)" == v24.21.0 ]]
export CI=1 EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 EXPO_NO_DOTENV=1

stage_args=()
target_args=()
scheme=TripPainting
action=build
if [[ $# -gt 2 ]]; then
  [[ "$3" == --settings-catalog && ( $# == 4 || ( $# == 5 && "$5" == --embedded-settings ) ) ]]
  stage_args=(--settings-catalog "$4")
  if [[ $# == 5 ]]; then stage_args+=(--embedded-settings); fi
  if [[ "$sdk" == iphoneos ]]; then
    [[ $# == 5 ]]
    target_args=(device-settings)
    scheme=MapSettingsDeviceQA
  else
    target_args=(settings)
    scheme=MapSettingsQA
    action=build-for-testing
    signing+=("ARCHS=$(uname -m)")
  fi
fi
stage_dir="$(python3 -B "$qa_dir/stage.py" "$stage_name" --sdk "$sdk" "${stage_args[@]}")"
"${TP_RN_RUBY:-ruby}" "$qa_dir/configure-project.rb" "$stage_dir/ios" "${target_args[@]}"
cd "$stage_dir"
"$TP_RN_NODE" node_modules/expo/bin/cli export:embed --platform ios --dev false \
  --entry-file index.js --bundle-output ios/TripPainting/main.jsbundle --assets-dest "$stage_dir/bundle-assets"
xcodebuild -workspace ios/TripPainting.xcworkspace -scheme "$scheme" -configuration Debug \
  -sdk "$sdk" -destination "$destination" -jobs 4 \
  -derivedDataPath "$stage_dir/DerivedData" -clonedSourcePackagesDirPath "$stage_dir/SourcePackages" \
  -disableAutomaticPackageResolution -onlyUsePackageVersionsFromResolvedFile -skipPackageUpdates \
  "${signing[@]}" "$action"
