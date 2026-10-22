import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";

// Read at config time (Node). Relative to cwd (worker/). Empty or missing migrations => no-op in setup.
const migrations = await readD1Migrations("migrations");

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: { bindings: { TEST_MIGRATIONS: migrations } },
          }),
        ],
        test: {
          name: "workers",
          include: ["test/workers/**/*.test.ts"],
          setupFiles: ["test/workers/setup.ts"],
        },
      },
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.contact-test.example.jsonc" },
            miniflare: { bindings: { CONTACT_TEST_TOKEN: "emulator-".concat("x".repeat(40)) } },
          }),
        ],
        test: {
          name: "contact-emulator",
          include: ["test/contact-emulator/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "node",
          setupFiles: ["test/unit/setup-network-guard.ts"],
          include: ["test/unit/**/*.test.ts"],
          environment: "node",
        },
      },
    ],
  },
});
