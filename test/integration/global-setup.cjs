const { loadDedicatedIntegrationEnvironment } = require('./environment.cjs');
const { assertIntegrationDatabase } = require('./database-guard.cjs');
const { diagnostic } = require('./diagnostics.cjs');

const STAGES = Object.freeze({
  ENVIRONMENT: 'Dedicated environment loading',
  TARGET: 'Target configuration validation',
  PRISMA_MODULE: 'Prisma module resolution',
  PRISMA_CLIENT: 'Prisma client construction',
  CONNECTION: 'Database connection',
  IDENTITY: 'Database identity verification',
  POSTGRES_VERSION: 'PostgreSQL version verification',
  MIGRATIONS: 'Migration count/name/status verification',
  CHECKSUMS: 'Migration checksum verification',
  SCHEMA: 'Live Prisma schema comparison',
  DISCONNECT: 'Prisma disconnect/cleanup',
});

const DEFAULT_CATEGORIES = Object.freeze({
  [STAGES.ENVIRONMENT]: 'ENVIRONMENT_LOAD_FAILED',
  [STAGES.TARGET]: 'CONFIGURATION_INVALID',
  [STAGES.PRISMA_MODULE]: 'PRISMA_MODULE_RESOLUTION_FAILED',
  [STAGES.PRISMA_CLIENT]: 'PRISMA_CLIENT_CONSTRUCTION_FAILED',
  [STAGES.CONNECTION]: 'CONNECTION_FAILED',
  [STAGES.IDENTITY]: 'IDENTITY_MISMATCH',
  [STAGES.POSTGRES_VERSION]: 'POSTGRES_VERSION_MISMATCH',
  [STAGES.MIGRATIONS]: 'MIGRATION_HISTORY_MISMATCH',
  [STAGES.CHECKSUMS]: 'MIGRATION_CHECKSUM_MISMATCH',
  [STAGES.SCHEMA]: 'SCHEMA_MISMATCH',
  [STAGES.DISCONNECT]: 'DISCONNECT_FAILED',
});


module.exports = async function integrationGlobalSetup() {
  let stage = STAGES.ENVIRONMENT;
  let prisma;
  let verificationFailure;
  let disconnectFailure;

  try {
    loadDedicatedIntegrationEnvironment((nextStage) => { stage = nextStage; });

    stage = STAGES.PRISMA_MODULE;
    let PrismaClient;
    try {
      ({ PrismaClient } = require('@prisma/client'));
    } catch (error) {
      verificationFailure = diagnostic(stage, error, DEFAULT_CATEGORIES[stage]);
    }

    if (!verificationFailure) {
      stage = STAGES.PRISMA_CLIENT;
      try {
        prisma = new PrismaClient();
      } catch (error) {
        verificationFailure = diagnostic(stage, error, DEFAULT_CATEGORIES[stage]);
      }
    }

    if (!verificationFailure) {
      stage = STAGES.CONNECTION;
      await prisma.$connect();
      const result = await assertIntegrationDatabase(prisma, (nextStage) => { stage = nextStage; });
      console.log(
        `[integration] Target verified: ${result.database}/${result.schema}, PostgreSQL ${result.postgresMajor}.x, ${result.successfulMigrations} migrations.`,
      );
    }
  } catch (error) {
    const fallbackCategory = [STAGES.ENVIRONMENT, STAGES.TARGET, STAGES.CONNECTION].includes(stage)
      ? DEFAULT_CATEGORIES[stage]
      : 'UNEXPECTED_ERROR';
    verificationFailure = diagnostic(stage, error, fallbackCategory);
  } finally {
    if (prisma) {
      stage = STAGES.DISCONNECT;
      try {
        await prisma.$disconnect();
      } catch (error) {
        disconnectFailure = diagnostic(STAGES.DISCONNECT, error, DEFAULT_CATEGORIES[STAGES.DISCONNECT]);
      }
    }
  }

  if (verificationFailure || disconnectFailure) {
    throw new Error([verificationFailure, disconnectFailure].filter(Boolean).join(' '));
  }
};
