import { env, applyD1Migrations } from "cloudflare:test";
import { vi } from "vitest";

// Applies worker/migrations/*.sql to the local D1 before each workers test file.
// No-op while the migrations directory has no .sql files.
if (env.TEST_MIGRATIONS.length > 0) {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
}

// Network guard for the workers project: any use of the global fetch THROWS (tests never reach the network). Tests may
// read call counts through vi.mocked(globalThis.fetch) but must not restore it.
export const NETWORK_DENIED = "network_access_denied: workers tests must not use the global fetch";
vi.spyOn(globalThis, "fetch").mockImplementation(() => {
  throw new Error(NETWORK_DENIED);
});
