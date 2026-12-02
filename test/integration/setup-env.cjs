const { loadDedicatedIntegrationEnvironment } = require('./environment.cjs');
const { reportDiagnostic, workerSetupError } = require('./diagnostics.cjs');

const STAGE = 'Worker environment setup';
const TARGET_STAGE = 'Worker environment target validation';
let stage = STAGE;

try {
  loadDedicatedIntegrationEnvironment((nextStage) => {
    stage = nextStage === 'Dedicated environment loading'
      ? STAGE
      : TARGET_STAGE;
  });
} catch (error) {
  const fallbackCategory = stage === TARGET_STAGE
    ? 'CONFIGURATION_INVALID'
    : 'ENVIRONMENT_LOAD_FAILED';
  reportDiagnostic(stage, error, fallbackCategory);
  throw workerSetupError(error, fallbackCategory);
}
