// Minimal ambient types for the two node:fs calls used by pure unit tests that read repository files
// (docs-drift and migration CHECK-list tests). Avoids adding @types/node as a dependency.
declare module "node:fs" {
  export function readFileSync(path: string, encoding: "utf8"): string;
  export function readdirSync(path: string): string[];
}
