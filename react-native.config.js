// Links React Native Firebase only when the Firebase native config files are present (see firebase/README.md).
// Firebase's Apple SDK needs dynamic frameworks, which app.config.ts turns on in the same case.
const { enabled } = require('./firebase/native-config');

const off = { platforms: { ios: null, android: null } };

module.exports = {
  dependencies: enabled ? {} : { '@react-native-firebase/app': off, '@react-native-firebase/auth': off },
};
