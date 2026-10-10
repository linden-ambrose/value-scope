import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("fetch via plugin", () => {
  it("GET /api/health returns 200 JSON", async () => {
    const res = await exports.default.fetch(new Request("http://localhost/api/health"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, milestone: "M0" });
  });

  it("unknown path returns 501 JSON not_implemented", async () => {
    const res = await exports.default.fetch(new Request("http://localhost/nope"));
    expect(res.status).toBe(501);
    expect(await res.json()).toEqual({ error: "not_implemented" });
  });
});
