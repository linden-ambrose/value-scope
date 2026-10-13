import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// The deployed entrypoint through the plugin (the M6 router; detailed behaviour is covered in test/workers/http/).
describe("fetch via plugin", () => {
  it("GET /api/health returns 200 JSON without provider detail", async () => {
    const res = await exports.default.fetch(new Request("http://localhost/api/health"));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-request-id")).toBeTruthy();
    const body = (await res.json()) as { ok: boolean; time: string; version: string };
    expect(body.ok).toBe(true);
    expect(typeof body.time).toBe("string");
    expect(Object.keys(body).sort()).toEqual(["ok", "time", "version"]);
  });

  it("unknown path returns the documented 404 not_found envelope", async () => {
    const res = await exports.default.fetch(new Request("http://localhost/nope"));
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string; requestId: string } };
    expect(body.error.code).toBe("not_found");
    expect(body.error.requestId).toBeTruthy();
  });
});
