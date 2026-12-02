const path = require('node:path');

const rootDir = __dirname;

module.exports = {
  rootDir,
  displayName: 'postgres-integration',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/test/integration/**/*.integration-spec.ts'],
  setupFiles: ['<rootDir>/test/integration/setup-env.cjs'],
  globalSetup: '<rootDir>/test/integration/global-setup.cjs',
  maxWorkers: 1,
  maxConcurrency: 1,
  testTimeout: 60_000,
  transform: {
    '^.+\\.(t|j)s$': 'ts-jest',
  },
  moduleFileExtensions: ['js', 'json', 'ts'],
  moduleNameMapper: {
    '^src/(.*)$': path.join(rootDir, 'src/$1'),
  },
};
