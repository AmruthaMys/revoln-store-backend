const SAFE_ERROR_NAMES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'PrismaClientInitializationError',
  'PrismaClientKnownRequestError',
  'PrismaClientUnknownRequestError',
  'PrismaClientValidationError',
  'IntegrationGuardError',
]);

const SAFE_CATEGORIES = new Set([
  'CONFIGURATION_INVALID',
  'IDENTITY_QUERY_FAILED',
  'IDENTITY_MISMATCH',
  'POSTGRES_VERSION_MISMATCH',
  'MIGRATION_HISTORY_QUERY_FAILED',
  'MIGRATION_HISTORY_MISMATCH',
  'MIGRATION_CHECKSUM_MISMATCH',
  'SCHEMA_MISMATCH',
  'CLI_FAILURE',
  'ENVIRONMENT_LOAD_FAILED',
  'PRISMA_MODULE_RESOLUTION_FAILED',
  'PRISMA_CLIENT_CONSTRUCTION_FAILED',
  'CONNECTION_FAILED',
  'DISCONNECT_FAILED',
  'TEST_FAILED',
  'CHECKOUT_OUTCOME_VALIDATION_FAILED',
  'LOSING_CHECKOUT_VALIDATION_FAILED',
  'WINNING_ORDER_REGISTRATION_FAILED',
  'WINNING_CART_CONSUMED_REGISTRATION_FAILED',
  'PERSISTED_STATE_ASSERTIONS_FAILED',
  'CART_STATE_ASSERTIONS_FAILED',
  'PARENT_LOCK_FAILED',
  'CONSUMED_CART_ITEM_STILL_EXISTS',
  'CONSUMED_CART_ITEM_SNAPSHOT_MISMATCH',
  'UNCONSUMED_CART_ITEM_MISSING',
  'UNCONSUMED_CART_ITEM_CHANGED',
  'CART_ITEM_OWNERSHIP_SNAPSHOT_MISSING',
  'UNREGISTERED_RELATED_ROWS',
  'REGISTERED_DELETE_COUNT_MISMATCH',
  'TRANSACTION_FAILED',
  'UNEXPECTED_ERROR',
]);

const SAFE_PRISMA_CODES = new Set([
  'P1001',
  'P2002',
  'P2028',
  'P2034',
]);

function safeErrorName(error) {
  return error && typeof error.name === 'string' && SAFE_ERROR_NAMES.has(error.name)
    ? error.name
    : 'OtherError';
}

function safePrismaCode(error) {
  if (!(error instanceof Error)) return undefined;
  for (const value of [error && error.safePrismaCode, error && error.code, error && error.errorCode]) {
    if (typeof value === 'string' && SAFE_PRISMA_CODES.has(value)) return value;
  }
  return undefined;
}

function diagnostic(stage, error, fallbackCategory = 'UNEXPECTED_ERROR') {
  const category = error && SAFE_CATEGORIES.has(error.safeCategory)
    ? error.safeCategory
    : SAFE_CATEGORIES.has(fallbackCategory)
      ? fallbackCategory
      : 'UNEXPECTED_ERROR';
  const code = safePrismaCode(error);
  return `[integration] Verification failed: stage="${stage}" error="${safeErrorName(error)}"${code ? ` prismaCode="${code}"` : ''} category="${category}".`;
}

function reportDiagnostic(stage, error, fallbackCategory = 'UNEXPECTED_ERROR') {
  console.error(diagnostic(stage, error, fallbackCategory));
}

function workerSetupError(error, fallbackCategory = 'ENVIRONMENT_LOAD_FAILED') {
  const category = error && SAFE_CATEGORIES.has(error.safeCategory)
    ? error.safeCategory
    : SAFE_CATEGORIES.has(fallbackCategory)
      ? fallbackCategory
      : 'UNEXPECTED_ERROR';
  const code = safePrismaCode(error);
  const safeError = new Error('Integration worker setup failed.');
  safeError.name = 'IntegrationGuardError';
  safeError.safeCategory = category;
  if (code) safeError.safePrismaCode = code;
  return safeError;
}

const SAFE_CLEANUP_CATEGORIES = new Set([
  'PARENT_LOCK_FAILED',
  'CONSUMED_CART_ITEM_STILL_EXISTS',
  'CONSUMED_CART_ITEM_SNAPSHOT_MISMATCH',
  'UNCONSUMED_CART_ITEM_MISSING',
  'UNCONSUMED_CART_ITEM_CHANGED',
  'CART_ITEM_OWNERSHIP_SNAPSHOT_MISSING',
  'UNREGISTERED_RELATED_ROWS',
  'REGISTERED_DELETE_COUNT_MISMATCH',
  'TRANSACTION_FAILED',
]);

const FIXTURE_CLEANUP_ERRORS = new WeakSet();
const FIXTURE_TEST_PHASE_ERRORS = new WeakSet();

const SAFE_TEST_PHASE_CATEGORIES = new Set([
  'CHECKOUT_OUTCOME_VALIDATION_FAILED',
  'LOSING_CHECKOUT_VALIDATION_FAILED',
  'WINNING_ORDER_REGISTRATION_FAILED',
  'WINNING_CART_CONSUMED_REGISTRATION_FAILED',
  'PERSISTED_STATE_ASSERTIONS_FAILED',
  'CART_STATE_ASSERTIONS_FAILED',
]);

function fixtureCleanupError(category) {
  const safeCategory = SAFE_CLEANUP_CATEGORIES.has(category)
    ? category
    : 'TRANSACTION_FAILED';
  const error = new Error('Fixture cleanup failed.');
  error.name = 'IntegrationGuardError';
  error.safeCategory = safeCategory;
  FIXTURE_CLEANUP_ERRORS.add(error);
  return error;
}

function isFixtureCleanupError(error) {
  return error && typeof error === 'object' && FIXTURE_CLEANUP_ERRORS.has(error);
}

function fixtureTestPhaseError(category) {
  const safeCategory = SAFE_TEST_PHASE_CATEGORIES.has(category)
    ? category
    : 'TEST_FAILED';
  const error = new Error('Fixture test phase failed.');
  error.name = 'IntegrationGuardError';
  error.safeCategory = safeCategory;
  FIXTURE_TEST_PHASE_ERRORS.add(error);
  return error;
}

function isFixtureTestPhaseError(error) {
  return error && typeof error === 'object' && FIXTURE_TEST_PHASE_ERRORS.has(error);
}

function fixtureDiagnosticSummary(stage, error, fallbackCategory, code) {
  const category = SAFE_CATEGORIES.has(fallbackCategory)
    ? fallbackCategory
    : 'UNEXPECTED_ERROR';
  return `stage="${stage}" error="${safeErrorName(error)}"${code ? ` prismaCode="${code}"` : ''} category="${category}"`;
}

function fixtureCleanupDiagnostic(error) {
  const safeCategory = isFixtureCleanupError(error) && SAFE_CLEANUP_CATEGORIES.has(error.safeCategory)
    ? error.safeCategory
    : 'TRANSACTION_FAILED';
  const code = isFixtureCleanupError(error) ? safePrismaCode(error) : undefined;
  const safeError = new Error(
    `[integration] Fixture cleanup failure: ${fixtureDiagnosticSummary('Fixture cleanup', error, safeCategory, code)}.`,
  );
  safeError.name = 'IntegrationGuardError';
  safeError.safeCategory = safeCategory;
  return safeError;
}

function fixtureLifecycleDiagnostic(testError, cleanupError) {
  const testCategory = isFixtureTestPhaseError(testError) &&
    SAFE_TEST_PHASE_CATEGORIES.has(testError.safeCategory)
    ? testError.safeCategory
    : 'TEST_FAILED';
  const testSummary = fixtureDiagnosticSummary(
    'Checkout contention test',
    testError,
    testCategory,
    safePrismaCode(testError),
  );
  const cleanupSummary = cleanupError
    ? fixtureDiagnosticSummary(
        'Fixture cleanup',
        cleanupError,
        isFixtureCleanupError(cleanupError) && SAFE_CLEANUP_CATEGORIES.has(cleanupError.safeCategory)
          ? cleanupError.safeCategory
          : 'TRANSACTION_FAILED',
        isFixtureCleanupError(cleanupError) ? safePrismaCode(cleanupError) : undefined,
      )
    : undefined;
  const safeError = new Error(
    `[integration] Original test failure: ${testSummary}.${cleanupSummary ? ` Fixture cleanup failure: ${cleanupSummary}.` : ''}`,
  );
  safeError.name = 'IntegrationGuardError';
  safeError.safeCategory = 'TEST_FAILED';
  return safeError;
}

module.exports = {
  SAFE_CATEGORIES,
  SAFE_ERROR_NAMES,
  SAFE_PRISMA_CODES,
  SAFE_CLEANUP_CATEGORIES,
  SAFE_TEST_PHASE_CATEGORIES,
  safeErrorName,
  safePrismaCode,
  diagnostic,
  reportDiagnostic,
  workerSetupError,
  fixtureCleanupError,
  isFixtureCleanupError,
  fixtureTestPhaseError,
  isFixtureTestPhaseError,
  fixtureCleanupDiagnostic,
  fixtureLifecycleDiagnostic,
};
