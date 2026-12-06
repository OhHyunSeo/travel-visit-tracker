const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (platform === 'android' && moduleName === 'react-native' &&
      context.originModulePath === path.join(__dirname, 'src/services/backgroundMapRecovery.native.ts')) {
    return { type: 'sourceFile', filePath: path.join(__dirname, 'pause-resume-settings-guard.js') };
  }
  return context.resolveRequest(context, moduleName, platform);
};
module.exports = config;
