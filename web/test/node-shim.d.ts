// Minimal ambient declarations for the node built-ins used by build/CSS tests (no @types/node installed).
declare module "node:fs" {
  export function existsSync(path: string): boolean;
  export function readFileSync(path: string, encoding: "utf8"): string;
  export function readdirSync(path: string): string[];
  export function statSync(path: string): { isDirectory(): boolean };
  export function mkdtempSync(prefix: string): string;
  export function rmSync(path: string, opts?: { recursive?: boolean; force?: boolean }): void;
}
declare module "node:os" { export function tmpdir(): string; }
declare module "node:path" { export function join(...parts: string[]): string; }
interface ImportMeta { readonly dirname: string }
declare module "node:url" { export function fileURLToPath(url: URL | string): string; }
declare module "node:crypto" { export function createHash(alg: string): { update(data: string): { digest(enc: "hex"): string } }; }
