import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

function parseJsonc(text: string): Record<string, unknown> {
  let out = "";
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inStr) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else out += c;
  }
  return JSON.parse(out) as Record<string, unknown>;
}

const prodText = readFileSync("wrangler.production.jsonc", "utf8");
const prod = parseJsonc(prodText);
const local = parseJsonc(readFileSync("wrangler.jsonc", "utf8"));

describe("wrangler.production.jsonc (website-first, M35)", () => {
  it("has no D1, queues, triggers, routes, account or ids", () => {
    for (const k of ["d1_databases", "queues", "triggers", "routes", "route", "services", "account_id", "kv_namespaces", "r2_buckets", "env"]) {
      expect(prod).not.toHaveProperty(k);
    }
    expect(prodText).not.toMatch(/database_id|account_id|"id"/);
  });

  it("is the same single Worker with workers.dev and preview URLs off", () => {
    expect(prod.name).toBe("valuescope");
    expect(prod.main).toBe("src/index.ts");
    expect(prod.compatibility_date).toBe(local.compatibility_date);
    expect(prod.workers_dev).toBe(false);
    expect(prod.preview_urls).toBe(false);
  });

  it("sets only the website-first vars", () => {
    expect(prod.vars).toEqual({ SCRAPING_ENABLED: "false", VALUESCOPE_MODE: "website_first" });
  });

  it("uses the same assets block as the local config and never the preview build", () => {
    expect(prod.assets).toEqual(local.assets);
    expect(prodText).not.toContain("dist-preview");
  });

  it("leaves wrangler.jsonc local, with bindings and crons, and without website-first mode", () => {
    expect(local).toHaveProperty("d1_databases");
    expect(local).toHaveProperty("queues");
    expect(local.vars).toEqual({ SCRAPING_ENABLED: "false" });
    expect(local).not.toHaveProperty("workers_dev");
  });
});

const exText = readFileSync("wrangler.production.contact.example.jsonc", "utf8");
const ex = parseJsonc(exText);

describe("wrangler.production.contact.example.jsonc (verified-recipient contact delivery)", () => {
  it("is the production config plus exactly one CONTACT_EMAIL binding", () => {
    const { send_email: _s, vars: exVars, ...rest } = ex;
    const { vars: prodVars, ...prodRest } = prod;
    expect(rest).toEqual(prodRest);
    expect(prod).not.toHaveProperty("send_email");
    expect(prodVars as object).not.toHaveProperty("CONTACT_TO_ADDRESS");
    expect(exVars).toEqual({ ...(prodVars as object), CONTACT_TO_ADDRESS: "verified-recipient@example.invalid" });
    const binding = (ex.send_email as { destination_address: string }[])[0]!;
    expect((exVars as Record<string, string>)["CONTACT_TO_ADDRESS"]).toBe(binding.destination_address);
    expect(ex.workers_dev).toBe(false);
    expect(ex.preview_urls).toBe(false);
    for (const k of ["d1_databases", "queues", "triggers", "routes", "route"]) expect(ex).not.toHaveProperty(k);
  });

  it("pins one placeholder recipient and the contact@ sender, with no real mailbox", () => {
    expect(ex.send_email).toEqual([
      { name: "CONTACT_EMAIL", destination_address: "verified-recipient@example.invalid", allowed_sender_addresses: ["contact@valuescope.shop"] },
    ]);
    expect(JSON.stringify(ex)).not.toMatch(/gmail|googlemail|allowed_destination_addresses/i);
    // The only email addresses anywhere in the file (comments included) are the placeholder and the sender.
    expect(new Set(exText.match(/[^\s"'<>(),]+@[^\s"'<>(),]*[^\s"'<>(),.]/g))).toEqual(new Set(["verified-recipient@example.invalid", "contact@valuescope.shop"]));
  });
});
