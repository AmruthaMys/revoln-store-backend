# PostgreSQL integration tests

## Commands

- Unit tests: `pnpm exec jest --runInBand`
- PostgreSQL integration tests: `pnpm test:integration`
- E2E smoke tests remain separate: `pnpm test:e2e`

The integration Jest config matches only `test/integration/**/*.integration-spec.ts`, runs with one worker, and does not include the existing E2E suite.

## Target validation and environment loading

The integration setup reads only `.env.integration-fresh.local` and extracts `DATABASE_URL` without loading dotenv files. It overwrites any inherited `DATABASE_URL`, then checks the exact approved Neon hostname, database, role, and port. Before test modules load, global setup connects once and verifies `public`, PostgreSQL 18.x, and exactly the 25 local migration names as successful history records, with no failed, unfinished, or rolled-back records. The guard never prints the URL or Prisma error details.

Use the integration command from `D:\REVOLN\backend`. Do not run integration specs through the ordinary E2E config or import the legacy E2E environment setup. The integration marker prevents `AppModule` from loading `.env` or `.env.integration.local`; its Nest config ignores dotenv files in this mode.

## Fixture ownership and cleanup

Use `IntegrationFixtureScope` to create roles, users, addresses, products, cart items, coupons, and unique idempotency keys. Call `registerCheckoutOrder()` after a checkout creates an order so generated rows are registered to the test scope. Cleanup first checks that all rows related to owned IDs are registered, then deletes only explicit registered IDs in foreign-key-safe order inside one transaction. It never truncates or clears a table. `withIntegrationFixtures()` preserves the original test failure if cleanup also fails.

Keep concurrency inside one test using coordinated promises/barriers. Fixture IDs are unique per scope; do not use shared hardcoded database IDs. If cleanup finds an unregistered related row, it aborts rather than deleting it.
