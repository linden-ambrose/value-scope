import { env, applyD1Migrations } from "cloudflare:test";

// Applies worker/migrations/*.sql to the local D1 before each workers test file.
// No-op while the migrations directory has no .sql files.
if (env.TEST_MIGRATIONS.length > 0) {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
}
