// The http seam types (src/http/contracts.ts) import SearchView from src/db/search, which names Cloudflare D1 types. The
// node unit project has `types: []`, so the D1 names are stubbed here (type-check only; unit tests never touch D1).
interface D1Result<T = Record<string, unknown>> { results: T[]; success: boolean; meta: { changes?: number; [k: string]: unknown } }
interface D1PreparedStatement {
  bind(...v: unknown[]): D1PreparedStatement;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
}
interface D1Database {
  prepare(sql: string): D1PreparedStatement;
  batch<T = Record<string, unknown>>(s: D1PreparedStatement[]): Promise<D1Result<T>[]>;
}
