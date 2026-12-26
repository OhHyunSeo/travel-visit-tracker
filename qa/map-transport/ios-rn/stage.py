"""Stage the separate React Native QA shell from the existing generated iOS inputs."""

import argparse
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
from settings_fixture import settings_region, stage_embedded_resources


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
PRODUCT = ROOT / 'travel_visit_tracker'
BUNDLE = 'app.trippainting.rnmapqa'
SETTINGS_BUNDLE = 'app.trippainting.rnmapsettingsqa'
DEVICE_SETTINGS_BUNDLE = 'app.trippainting.rnmapdevicesettingsqa'


def stage_settings_module_provider(ios, app):
    provider = ios / 'Pods/Target Support Files/Pods-TripPainting/ExpoModulesProvider.swift'
    source = provider.read_text()
    marker = '#if EXPO_CONFIGURATION_DEBUG\n'
    if marker not in source or 'ExpoDevLauncherReactDelegateHandler.self' not in source:
        raise RuntimeError('The generated Expo provider changed. Check the settings app module registration.')
    # Keep the production module list, but do not let the Debug launcher replace the test screen.
    (app / 'QAExpoModulesProvider.swift').write_text(source.replace(marker, '#if false\n'))


def stage(name, sdk, settings_catalog=None, embedded=False):
    bundle = BUNDLE
    if settings_catalog:
        bundle = DEVICE_SETTINGS_BUNDLE if sdk == 'iphoneos' else SETTINGS_BUNDLE
    build = HERE / '.build'
    build.mkdir(exist_ok=True)
    assert not build.is_symlink()
    target = build / name
    target.mkdir(mode=0o700)
    ios = target / 'ios'
    ios.mkdir()
    for item in ('TripPainting', 'TripPainting.xcodeproj', 'TripPainting.xcworkspace', 'Pods', 'build'):
        subprocess.run(['cp', '-cR', '-P', str(PRODUCT / 'ios' / item), str(ios / item)], check=True)
    for item in ('Podfile.lock', 'Podfile.properties.json'):
        shutil.copyfile(PRODUCT / 'ios' / item, ios / item)
    (target / 'node_modules').symlink_to(PRODUCT / 'node_modules', target_is_directory=True)
    subprocess.run([
        os.environ.get('TP_RN_NODE', 'node'), str(HERE / 'stage-bootstrap.cjs'), str(target),
        str(PRODUCT / 'plugins/with-ios-map-bootstrap.js'),
    ], check=True, stdout=sys.stderr)
    cached_packages = PRODUCT / '.build' / ('device' if sdk == 'iphoneos' else 'ios') / 'SourcePackages'
    subprocess.run(['cp', '-cR', '-P', str(cached_packages), str(target / 'SourcePackages')], check=True)

    app = ios / 'TripPainting'
    shutil.copyfile(app / 'AppDelegate.swift', target / 'ProductAppDelegate.swift')
    if settings_catalog:
        stage_settings_module_provider(ios, app)
        shutil.copyfile(HERE / 'SettingsAppDelegate.swift', app / 'AppDelegate.swift')
        shutil.copyfile(HERE / 'SettingsEmbeddedFixture.swift', app / 'SettingsEmbeddedFixture.swift')
        shutil.copyfile(HERE / 'SettingsArchive.swift', app / 'SettingsArchive.swift')
        if sdk == 'iphonesimulator':
            shutil.copyfile(HERE / 'SettingsUITests.swift', ios / 'SettingsUITests.swift')
        if embedded:
            stage_embedded_resources(settings_catalog, app)
    else:
        for name in ('AppDelegate.swift', 'TPRNBootstrap.h', 'TPRNBootstrap.m', 'QAExpoModulesProvider.swift'):
            shutil.copyfile(HERE / name, app / name)
        for name in ('TPTransport.h', 'TPTransport.m', 'TPHTTPExchange.h', 'TPHTTPExchange.m'):
            shutil.copyfile(HERE.parent / 'ios' / name, app / name)
    (app / 'TripPainting-Bridging-Header.h').write_text('' if settings_catalog else '#import "TPRNBootstrap.h"\n')
    (app / 'TripPainting.entitlements').unlink()
    (ios / '.xcode.env').write_text('export NODE_BINARY="${TP_RN_NODE:?Set TP_RN_NODE}"\n')
    info = {
        'CFBundleDisplayName': '지도 설정 시험' if settings_catalog else 'React Native 지도 시험',
        'CFBundleIdentifier': '$(PRODUCT_BUNDLE_IDENTIFIER)',
        'CFBundleExecutable': '$(EXECUTABLE_NAME)', 'CFBundlePackageType': 'APPL',
        'CFBundleInfoDictionaryVersion': '6.0', 'CFBundleName': '$(PRODUCT_NAME)',
        'CFBundleShortVersionString': '0.1.0', 'CFBundleVersion': '1',
        'UILaunchStoryboardName': 'SplashScreen',
        'NSLocalNetworkUsageDescription': '별도 시험용 지도 서버에 연결합니다.',
        'UIApplicationSceneManifest': {'UIApplicationSupportsMultipleScenes': False,
            'UISceneConfigurations': {'UIWindowSceneSessionRoleApplication': [{
                'UISceneDelegateClassName': 'TPRNQAScene', 'UISceneConfigurationName': 'QA',
            }]}},
    }
    config = {'name': 'RN Map QA', 'slug': 'rn-map-qa', 'ios': {'bundleIdentifier': bundle}}
    if settings_catalog:
        info['CFBundleURLTypes'] = [{'CFBundleURLSchemes': [bundle]}]
        config['scheme'] = bundle
        area = settings_region(json.loads(settings_catalog.read_bytes())['regions'][0]['regionId'])
        config['extra'] = {'settingsRegion': area}
    if embedded:
        del info['NSLocalNetworkUsageDescription']
        info['NSLocationWhenInUseUsageDescription'] = '화면을 켜 둔 동안 현재 지역에서 5분 체류하면 시험 방문을 기록합니다.'
        config['extra']['settingsLocationTrial'] = sdk
    (app / 'Info.plist').write_bytes(plistlib.dumps(info))
    (target / 'app.json').write_text(json.dumps({'expo': config}))
    deps = json.loads((PRODUCT / 'package.json').read_text())['dependencies']
    modules = ['expo', 'expo-constants', 'expo-sqlite', 'react', 'react-native', '@maplibre/maplibre-react-native']
    if settings_catalog:
        modules += ['expo-crypto', 'expo-file-system', 'expo-image-picker', 'expo-linking', 'expo-router',
                    'expo-location', 'expo-secure-store', 'expo-task-manager', 'react-native-safe-area-context',
                    'react-native-screens', 'zustand']
    (target / 'package.json').write_text(json.dumps({'name': 'trip-painting-rn-map-qa', 'version': '0.1.0',
        'private': True, 'main': 'index.js', 'dependencies': {key: deps[key] for key in modules}}))
    if settings_catalog:
        product = target / 'product-routes'
        shutil.copytree(PRODUCT / 'src', product / 'src')
        (target / 'product-source').symlink_to(product / 'src', target_is_directory=True)
        shutil.copyfile(settings_catalog, product / 'src/data/reviewed-background-map.json')
        for name in ('(tabs)/index.tsx', 'region/[id].tsx'):
            destination = product / 'app' / name
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(PRODUCT / 'app' / name, destination)
        shutil.copyfile(HERE / 'settings-entry.js', target / 'index.js')
        shutil.copytree(HERE / 'settings-routes', target / 'settings-routes')
    else:
        (target / 'product-source').symlink_to(PRODUCT / 'src', target_is_directory=True)
        shutil.copyfile(HERE / 'pack-recovery.js', target / 'pack-recovery.js')
        shutil.copyfile(HERE / 'index.js', target / 'index.js')
    (target / 'babel.config.js').write_text("module.exports = { presets: ['babel-preset-expo'] };\n")
    metro = """const fs = require('node:fs');
const { getDefaultConfig } = require('expo/metro-config');
const config = getDefaultConfig(__dirname);
config.watchFolders = [...new Set([...config.watchFolders, fs.realpathSync('./node_modules'),
  fs.realpathSync('./product-source')])];
"""
    if settings_catalog:
        metro += 'config.transformer.unstable_allowRequireContext = true;\n'
    (target / 'metro.config.js').write_text(metro + 'module.exports = config;\n')
    print(target)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('name', help='name for a new owned QA staging directory')
    parser.add_argument('--sdk', choices=('iphonesimulator', 'iphoneos'), default='iphonesimulator')
    parser.add_argument('--settings-catalog', type=Path, help='reviewed synthetic catalog for the settings target')
    parser.add_argument('--embedded-settings', action='store_true', help='include a private, loopback-only server in the settings app')
    args = parser.parse_args()
    if not args.name.isascii() or not args.name.replace('-', '').isalnum():
        parser.error('use an ASCII name with letters, digits and hyphens')
    if args.settings_catalog and not args.settings_catalog.is_file():
        parser.error('the settings target requires a local catalog')
    if args.embedded_settings and not args.settings_catalog:
        parser.error('the embedded fixture requires a local catalog')
    if args.settings_catalog and args.sdk == 'iphoneos' and not args.embedded_settings:
        parser.error('the device settings target requires the embedded fixture')
    stage(args.name, args.sdk, args.settings_catalog, args.embedded_settings)
