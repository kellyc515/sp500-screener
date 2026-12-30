/**
 * The one place that supplies the contact info SEC requires on every request.
 *
 * It comes ONLY from the SEC_USER_AGENT setting: the repo secret in GitHub
 * Actions, or .env locally. There is deliberately no built-in fallback - this
 * repo is public, so a real contact must never be written in the code, and a
 * missing setting should stop with a clear message rather than be hidden.
 */

const fs = require('fs');
const path = require('path');

const ENV_FILE = path.join(__dirname, '..', '.env');

function readFromEnvFile() {
  if (!fs.existsSync(ENV_FILE)) return '';
  const line = fs.readFileSync(ENV_FILE, 'utf8').split('\n').find((l) => /^\s*SEC_USER_AGENT\s*=/.test(l));
  if (!line) return '';
  return line.slice(line.indexOf('=') + 1).trim().replace(/^(["'])(.*)\1$/, '$2').trim();
}

function requireSecUserAgent() {
  const value = (process.env.SEC_USER_AGENT || '').trim() || readFromEnvFile();
  if (!value) {
    throw new Error('SEC_USER_AGENT is not set. SEC requires a name and contact email on every request. '
      + 'Set it in .env (see .env.example), or as a repository secret for GitHub Actions.');
  }
  return value;
}

module.exports = { requireSecUserAgent };
