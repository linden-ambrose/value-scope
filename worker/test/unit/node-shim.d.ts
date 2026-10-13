// Minimal ambient types for the two node:fs calls used by pure unit tests that read repository files
// (docs-drift and migration CHECK-list tests). Avoids adding @types/node as a dependency.
declare module "node:fs" {
  export function readFileSync(path: string, encoding: "utf8"): string;
  export function readdirSync(path: string): string[];
  export function writeFileSync(path: string, data: string, encoding: "utf8"): void;
  export function existsSync(path: string): boolean;
}

declare const process: { readonly env: Record<string, string | undefined> };

// node:sqlite (Node >= 22.5) for the migration test: real SQLite semantics without a new dependency.
declare module "node:sqlite" {
  export class DatabaseSync {
    constructor(path: string);
    exec(sql: string): void;
    prepare(sql: string): {
      run(...p: unknown[]): unknown;
      get(...p: unknown[]): Record<string, unknown> | undefined;
      all(...p: unknown[]): Record<string, unknown>[];
    };
    close(): void;
  }
}
