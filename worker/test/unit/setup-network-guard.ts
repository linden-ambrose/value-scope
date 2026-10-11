// Vitest setupFile for the node project: any network call a test forgot to stub fails loudly.
// Guards global fetch and node:http/https request/get. (node:net is left alone: Vitest's own transport may use it.)
export {};
const g = globalThis as unknown as Record<string, unknown>;
const deny = (): never => { throw new Error("UNSTUBBED_NETWORK_CALL"); };
g["fetch"] = deny;
// Runtime guard covers the default-export/namespace route and globals. Named ESM imports (e.g. `import { request } from
// "node:http"`) bind before this runs and bypass it: the static scan in secrets.test.ts is the control for those.
for (const ctor of ["WebSocket", "EventSource"]) if (ctor in g) g[ctor] = deny;

for (const name of ["node:http", "node:https", "node:http2", "node:tls"]) {
  try {
    const mod = (await import(/* @vite-ignore */ name)) as { default?: Record<string, unknown> } & Record<string, unknown>;
    const target = mod.default ?? mod;
    for (const fn of name === "node:http2" || name === "node:tls" ? ["connect"] : ["request", "get"]) {
      try { target[fn] = deny; } catch { /* read-only export: skip */ }
    }
  } catch { /* module unavailable */ }
}
