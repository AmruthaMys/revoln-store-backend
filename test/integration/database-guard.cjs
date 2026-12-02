const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { EXPECTED, validateConfiguredTarget } = require('./environment.cjs');
const { SAFE_CATEGORIES, safePrismaCode } = require('./diagnostics.cjs');

const MIGRATIONS_DIR = path.resolve(__dirname, '../../prisma/migrations');
const BACKEND_DIR = path.resolve(__dirname, '../..');
const SCHEMA_FILE = path.join(BACKEND_DIR, 'prisma/schema.prisma');

function guardError(category, cause) {
  const safeCategory = SAFE_CATEGORIES.has(category) ? category : 'CLI_FAILURE';
  const error = new Error('Integration verification failed.');
  error.name = 'IntegrationGuardError';
  error.safeCategory = safeCategory;
  const code = safePrismaCode(cause);
  if (code) error.safePrismaCode = code;
  return error;
}

function expectedMigrationNames() {
  const entries = fs.readdirSync(MIGRATIONS_DIR, { withFileTypes: true });
  const directories = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  if (directories.length !== 25) {
    throw guardError('MIGRATION_HISTORY_MISMATCH');
  }

  for (const name of directories) {
    const migrationFile = path.join(MIGRATIONS_DIR, name, 'migration.sql');
    if (!fs.existsSync(migrationFile) || !fs.statSync(migrationFile).isFile()) {
      throw guardError('MIGRATION_HISTORY_MISMATCH');
    }
    fs.accessSync(migrationFile, fs.constants.R_OK);
  }

  return directories;
}

function expectedMigrationChecksums(migrations) {
  return new Map(migrations.map((name) => {
    const migrationFile = path.join(MIGRATIONS_DIR, name, 'migration.sql');
    const checksum = createHash('sha256').update(fs.readFileSync(migrationFile)).digest('hex');
    return [name, checksum];
  }));
}

function assertLiveSchemaMatchesPrisma(setStage = () => {}) {
  setStage('Target configuration validation');
  const databaseUrl = process.env.DATABASE_URL;
  try {
    validateConfiguredTarget(databaseUrl);
  } catch (error) {
    throw guardError('CONFIGURATION_INVALID', error);
  }

  let result;
  try {
    setStage('Prisma module resolution');
    const cliPath = require.resolve('prisma/build/index.js');
    setStage('Live Prisma schema comparison');
    result = spawnSync(process.execPath, [
      cliPath,
      'migrate',
      'diff',
      '--from-schema-datasource', SCHEMA_FILE,
      '--to-schema-datamodel', SCHEMA_FILE,
      '--exit-code',
    ], {
      cwd: BACKEND_DIR,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 60_000,
      maxBuffer: 8 * 1024 * 1024,
    });
  } catch (error) {
    throw guardError('CLI_FAILURE', error);
  }

  if (result.error) {
    throw guardError('CLI_FAILURE', result.error);
  }
  if (result.status === 2) {
    throw guardError('SCHEMA_MISMATCH');
  }
  if (result.status !== 0) {
    throw guardError('CLI_FAILURE');
  }
}

async function assertIntegrationDatabase(prisma, setStage = () => {}) {
  setStage('Migration count/name/status verification');
  const migrations = expectedMigrationNames();

  setStage('Migration checksum verification');
  const expectedChecksums = expectedMigrationChecksums(migrations);
  let identity;

  setStage('Database identity verification');
  try {
    const rows = await prisma.$queryRawUnsafe(
      "SELECT current_database() AS database, current_user AS role, current_schema() AS schema, version() AS version, to_regclass('public._prisma_migrations')::text AS migration_table",
    );
    identity = rows[0];
  } catch (error) {
    throw guardError('IDENTITY_QUERY_FAILED', error);
  }

  if (
    identity.database !== EXPECTED.database ||
    identity.role !== EXPECTED.role ||
    identity.schema !== 'public'
  ) {
    throw guardError('IDENTITY_MISMATCH');
  }

  setStage('PostgreSQL version verification');
  if (!String(identity.version).startsWith('PostgreSQL 18.')) {
    throw guardError('POSTGRES_VERSION_MISMATCH');
  }

  setStage('Migration count/name/status verification');
  if (!identity.migration_table) {
    throw guardError('MIGRATION_HISTORY_MISMATCH');
  }

  let records;
  try {
    records = await prisma.$queryRawUnsafe(
      'SELECT migration_name, checksum, finished_at, rolled_back_at FROM public."_prisma_migrations" ORDER BY migration_name',
    );
  } catch (error) {
    throw guardError('MIGRATION_HISTORY_QUERY_FAILED', error);
  }

  const successful = records.filter((row) => row.finished_at && !row.rolled_back_at);
  const failedOrUnfinished = records.filter((row) => !row.finished_at && !row.rolled_back_at);
  const rolledBack = records.filter((row) => row.rolled_back_at);
  const actualNames = successful.map((row) => row.migration_name).sort();
  const sameNames =
    actualNames.length === migrations.length &&
    actualNames.every((name, index) => name === migrations[index]);
  const checksumsMatch = successful.every(
    (row) => expectedChecksums.get(row.migration_name) === row.checksum,
  );

  setStage('Migration count/name/status verification');
  if (
    records.length !== 25 ||
    successful.length !== 25 ||
    failedOrUnfinished.length !== 0 ||
    rolledBack.length !== 0 ||
    !sameNames
  ) {
    throw guardError('MIGRATION_HISTORY_MISMATCH');
  }

  setStage('Migration checksum verification');
  if (!checksumsMatch) throw guardError('MIGRATION_CHECKSUM_MISMATCH');

  assertLiveSchemaMatchesPrisma(setStage);

  return {
    database: identity.database,
    role: identity.role,
    schema: identity.schema,
    postgresMajor: 18,
    successfulMigrations: successful.length,
  };
}

module.exports = {
  assertIntegrationDatabase,
  assertLiveSchemaMatchesPrisma,
  guardError,
  expectedMigrationChecksums,
  expectedMigrationNames,
};
