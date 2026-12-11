// Shared by app.config.ts and react-native.config.js: are the Firebase native config files present?
// Without both, React Native Firebase is neither linked nor configured, so builds stay exactly as before.
//
// Where the files come from, first match wins (they are not committed: their API keys trip the secret scan):
//   1. GOOGLE_SERVICES_INFO_PLIST / GOOGLE_SERVICES_JSON: paths, e.g. EAS file environment variables.
//   2. GOOGLE_SERVICES_INFO_PLIST_BASE64 / GOOGLE_SERVICES_JSON_BASE64: the file contents in base64, e.g. EAS
//      "sensitive" string variables. Written to firebase/ (ignored by git) when the config is read.
//   3. firebase/GoogleService-Info.plist and firebase/google-services.json on this machine.
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const env = (k) => (process.env[k] && process.env[k].trim() ? process.env[k].trim() : undefined);

function locate(pathVar, base64Var, fallback) {
  if (env(pathVar)) return path.resolve(root, env(pathVar));
  const target = path.resolve(root, fallback);
  const b64 = env(base64Var);
  if (b64) {
    const content = Buffer.from(b64, 'base64');
    let current = null;
    try {
      current = fs.readFileSync(target);
    } catch {
      // not written yet
    }
    if (!current || !current.equals(content)) fs.writeFileSync(target, content);
  }
  return target;
}

const iosFile = locate('GOOGLE_SERVICES_INFO_PLIST', 'GOOGLE_SERVICES_INFO_PLIST_BASE64', 'firebase/GoogleService-Info.plist');
const androidFile = locate('GOOGLE_SERVICES_JSON', 'GOOGLE_SERVICES_JSON_BASE64', 'firebase/google-services.json');
const enabled = fs.existsSync(iosFile) && fs.existsSync(androidFile);

const rel = (p) => `./${path.relative(root, p).split(path.sep).join('/')}`;

module.exports = { iosFile: rel(iosFile), androidFile: rel(androidFile), enabled };
