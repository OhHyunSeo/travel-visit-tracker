const { CodeGenerator, withAppBuildGradle, withMainApplication } = require('expo/config-plugins');
const { readFile, writeFile } = require('node:fs/promises');
const path = require('node:path');

const name = 'TripPaintingOfflineMapsPackage.kt';

function mapLibreSdkDefault(properties, key) {
  const item = properties.split(/\r?\n/).find((line) =>
    line.startsWith(`org.maplibre.reactnative.${key}=`),
  );
  const value = item?.split('=')[1]?.trim();
  if (!value || !/^[A-Za-z0-9_.+-]+$/.test(value)) {
    throw new Error(`Missing MapLibre Android ${key}`);
  }
  return value;
}

module.exports = function withAndroidOfflineMaps(config) {
  config = withAppBuildGradle(config, async (config) => {
    const gradle = config.modResults;
    if (gradle.language !== 'groovy') {
      throw new Error('Trip Painting offline maps require an Android Groovy app project');
    }
    const wrapper = require.resolve('@maplibre/maplibre-react-native/package.json', {
      paths: [config.modRequest.projectRoot],
    });
    const properties = await readFile(path.join(path.dirname(wrapper), 'android/gradle.properties'), 'utf8');
    const variant = mapLibreSdkDefault(properties, 'nativeVariant');
    const version = mapLibreSdkDefault(properties, 'nativeVersion');
    gradle.contents = CodeGenerator.mergeContents({
      tag: 'trip-painting-maplibre-native-dependency',
      src: gradle.contents,
      newSrc: [
        '    def tripMapLibreOption = { key, fallback ->',
        "        def property = 'org.maplibre.reactnative.' + key",
        '        rootProject.ext.has(property) ? rootProject.ext.get(property) :',
        '                providers.gradleProperty(property).getOrElse(fallback)',
        '    }',
        `    def tripMapLibreVariant = tripMapLibreOption('nativeVariant', '${variant}')`,
        `    def tripMapLibreVersion = tripMapLibreOption('nativeVersion', '${version}')`,
        '    implementation("org.maplibre.gl:android-sdk-${tripMapLibreVariant}:${tripMapLibreVersion}")',
      ].join('\n'),
      anchor: /^dependencies\s*\{/,
      offset: 1,
      comment: '//',
    }).contents;
    return config;
  });
  return withMainApplication(config, async (config) => {
    const main = config.modResults;
    const appPackage = main.contents.match(/^package ([\w.]+)$/m)?.[1];
    if (!main.path.endsWith('.kt') || !appPackage) {
      throw new Error('Trip Painting offline maps require a Kotlin MainApplication');
    }
    const registration = CodeGenerator.mergeContents({
      tag: 'trip-painting-offline-maps-package',
      src: main.contents,
      newSrc: '          add(TripPaintingOfflineMapsPackage())',
      anchor: /^\s*\/\/ add\(MyReactNativePackage\(\)\)\s*$/,
      offset: 1,
      comment: '//',
    }).contents;
    main.contents = CodeGenerator.mergeContents({
      tag: 'trip-painting-offline-maps-startup',
      src: registration,
      newSrc: '    TripPaintingOfflineMapsPackage.configure(this)',
      anchor: /^\s*loadReactNative\(this\)\s*$/,
      offset: 0,
      comment: '//',
    }).contents;
    const source = await readFile(require.resolve(`./android/${name}`), 'utf8');
    await writeFile(
      path.join(path.dirname(main.path), name),
      source.replace('__APP_PACKAGE__', appPackage),
    );
    return config;
  });
};
