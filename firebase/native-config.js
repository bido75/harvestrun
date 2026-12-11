// Shared by app.config.ts and react-native.config.js: are the Firebase native config files present?
// Without both, React Native Firebase is neither linked nor configured, so builds stay exactly as before.
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const resolve = (envValue, fallback) => path.resolve(root, envValue && envValue.trim() ? envValue.trim() : fallback);

const iosFile = resolve(process.env.GOOGLE_SERVICES_INFO_PLIST, 'firebase/GoogleService-Info.plist');
const androidFile = resolve(process.env.GOOGLE_SERVICES_JSON, 'firebase/google-services.json');
const enabled = fs.existsSync(iosFile) && fs.existsSync(androidFile);

const rel = (p) => `./${path.relative(root, p).split(path.sep).join('/')}`;

module.exports = { iosFile: rel(iosFile), androidFile: rel(androidFile), enabled };
