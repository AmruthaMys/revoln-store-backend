const fs = require('node:fs');
const path = require('node:path');
const { randomBytes } = require('node:crypto');

const ENV_FILE = path.resolve(__dirname, '../../.env.integration-fresh.local');
const EXPECTED = Object.freeze({
  hostname: 'ep-dark-snow-bd0dxywn-pooler.c-8.us-east-2.aws.neon.tech',
  database: 'neondb',
  role: 'neondb_owner',
  port: 5432,
});

function readDedicatedDatabaseUrl() {
  if (!fs.existsSync(ENV_FILE)) {
    throw new Error('Dedicated integration database configuration is missing.');
  }

  const contents = fs.readFileSync(ENV_FILE, 'utf8');
  const matches = contents.match(/^\s*(?:export\s+)?DATABASE_URL\s*=.*$/gm) || [];
  if (matches.length !== 1) {
    throw new Error('Dedicated integration configuration must contain exactly one DATABASE_URL.');
  }

  let value = matches[0].replace(/^\s*(?:export\s+)?DATABASE_URL\s*=\s*/, '').trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1);
  } else {
    value = value.replace(/\s+#.*$/, '').trim();
  }

  if (!value) {
    throw new Error('Dedicated integration DATABASE_URL is empty.');
  }

  return value;
}

function validateConfiguredTarget(databaseUrl) {
  let parsed;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error('Dedicated integration DATABASE_URL is not a valid URL.');
  }

  const database = decodeURIComponent(parsed.pathname.replace(/^\/+/, '').split('/')[0] || '');
  const role = decodeURIComponent(parsed.username);
  const port = parsed.port ? Number(parsed.port) : 5432;

  if (
    !['postgres:', 'postgresql:'].includes(parsed.protocol) ||
    parsed.hostname !== EXPECTED.hostname ||
    database !== EXPECTED.database ||
    role !== EXPECTED.role ||
    port !== EXPECTED.port
  ) {
    throw new Error('Dedicated integration DATABASE_URL does not match the approved target.');
  }

  return { ...EXPECTED };
}

function loadDedicatedIntegrationEnvironment(setStage = () => {}) {
  setStage('Dedicated environment loading');
  const databaseUrl = readDedicatedDatabaseUrl();
  setStage('Target configuration validation');
  const target = validateConfiguredTarget(databaseUrl);

  // Assign explicitly so inherited shell values and dotenv files cannot win.
  process.env.DATABASE_URL = databaseUrl;
  process.env.REVOLN_INTEGRATION_TEST = 'true';
  process.env.JWT_ACCESS_SECRET = randomBytes(48).toString('base64url');
  process.env.JWT_REFRESH_SECRET = randomBytes(48).toString('base64url');

  return target;
}

module.exports = {
  EXPECTED,
  ENV_FILE,
  loadDedicatedIntegrationEnvironment,
  validateConfiguredTarget,
};
