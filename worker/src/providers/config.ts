// Provider configuration gate (M4 P1). Reads only the env object it is handed (never process.env or .env). Secrets are
// opaque wrappers that redact on string/JSON/inspect. Merely having keys in env never allows a live call.

const REDACTED = "[REDACTED]";

export class Secret {
  readonly #value: string;
  constructor(value: string) {
    this.#value = value;
    Object.freeze(this);
  }
  /** The only way to read the value; call at the single point of use (an Authorization header). */
  reveal(): string { return this.#value; }
  toString(): string { return REDACTED; }
  toJSON(): string { return REDACTED; }
  [Symbol.for("nodejs.util.inspect.custom")](): string { return REDACTED; }
}

export class ConfigError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code); // fixed code only, never a value
    this.name = "ConfigError";
    this.code = code;
  }
}

/** True ONLY for the exact string "true". */
export function parseScrapingEnabled(raw: unknown): boolean {
  return raw === "true";
}

/** The prototype silently fell back to the demo key; the TS config refuses it. Throws a ConfigError with a fixed code. */
export function assertNoDemoKey(value: unknown): void {
  if (typeof value === "string" && value.trim().toUpperCase() === "DEMO_KEY") throw new ConfigError("demo_key_forbidden");
}

// Fail-closed by design: a whitespace-padded secret throws and so blocks ALL provider config until the secret is fixed.
function secretOf(raw: unknown): Secret | null {
  if (typeof raw !== "string" || raw === "") return null;
  if (raw.trim() !== raw) throw new ConfigError("secret_has_whitespace");
  return new Secret(raw);
}

export interface ProviderConfig {
  readonly scrapingEnabled: boolean;
  /** Set by the M5 composition root only, when it has wired a live transport. */
  readonly liveTransportEnabled: boolean;
  readonly brightDataApiKey: Secret | null;
  readonly fdcApiKey: Secret | null;
}

// Module-private registry: ONLY objects returned by readProviderConfig are valid configs (forged/cloned objects are not).
const validatedConfigs = new WeakSet<object>();

/** True only for the exact frozen object returned by readProviderConfig (spread/clone/JSON/Object.create copies are false). */
export function isValidatedProviderConfig(x: unknown): x is ProviderConfig {
  return typeof x === "object" && x !== null && validatedConfigs.has(x);
}

/** The SINGLE validated configuration entry point. */
export function readProviderConfig(
  env: Readonly<Record<string, unknown>>,
  injected?: { readonly liveTransportEnabled?: boolean },
): ProviderConfig {
  assertNoDemoKey(env["FDC_API_KEY"]);
  assertNoDemoKey(env["BRIGHT_DATA_API_KEY"]);
  const cfg: ProviderConfig = Object.freeze({
    scrapingEnabled: parseScrapingEnabled(env["SCRAPING_ENABLED"]),
    liveTransportEnabled: injected?.liveTransportEnabled === true,
    brightDataApiKey: secretOf(env["BRIGHT_DATA_API_KEY"]),
    fdcApiKey: secretOf(env["FDC_API_KEY"]),
  });
  validatedConfigs.add(cfg);
  return cfg;
}

export function liveCallsAllowed(cfg: unknown): boolean {
  if (!isValidatedProviderConfig(cfg)) return false;
  return cfg.scrapingEnabled === true && cfg.liveTransportEnabled === true;
}
