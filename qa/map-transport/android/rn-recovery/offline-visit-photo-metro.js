const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (platform === 'android' && moduleName === 'expo-image-picker' &&
      context.originModulePath === path.join(__dirname, 'src/services/photos.native.ts')) {
    return { type: 'sourceFile', filePath: path.join(__dirname, 'offline-visit-photo-picker.js') };
  }
  return context.resolveRequest(context, moduleName, platform);
};
module.exports = config;
