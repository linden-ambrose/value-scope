// Global script (no top-level import/export) so it augments the Cloudflare namespace.
type ValueScopeWorkerEnv = import("../../src/index").Env;

declare namespace Cloudflare {
  interface Env extends ValueScopeWorkerEnv {
    TEST_MIGRATIONS: import("@cloudflare/vitest-plugin").D1Migration[];
  }
  interface GlobalProps {
    mainModule: typeof import("../../src/index");
  }
}
