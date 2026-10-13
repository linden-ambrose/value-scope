import { describe, expect, it } from "vitest";
import { clientBucket, clientCounterKey, clientIdentity, nextUtcMidnight, utcDayKey } from "../../../src/http/client-key";

describe("client identity", () => {
  it.each([
    ["198.51.100.4", "v4:198.51.100.4"],
    [" 198.51.100.4 ", "v4:198.51.100.4"],
    ["2001:db8:abcd:12::1", "v6:2001:db8:abcd:12::/64"],
    ["2001:0DB8:ABCD:0012:ffff:1:2:3", "v6:2001:db8:abcd:12::/64"],
    ["2001:db8:abcd:12:1:2:3:4%eth0", "v6:2001:db8:abcd:12::/64"],
    ["::1", "v6:0:0:0:0::/64"],
    ["::ffff:198.51.100.4", "v4:198.51.100.4"],
    ["64:ff9b::1.2.3.4", "v6:64:ff9b:0:0::/64"],
  ])("%s => %s", (ip, id) => expect(clientIdentity(ip)).toBe(id));

  it.each(["", "999.1.1.1", "01.2.3.4", "1.2.3", "2001:db8::1::2", "2001:db8:abcd:12:1:2:3:4:5", "gggg::1", "not-an-ip", "1:2:3:4:5:6:7"])(
    "%s => null", (ip) => expect(clientIdentity(ip)).toBeNull(),
  );

  it("key is an HMAC (no raw address) per UTC day; no salt => unsalted per-address hash; no address => shared ip:unknown bucket", async () => {
    const now = Date.parse("2033-04-10T23:59:59.000Z");
    const req = (ip?: string) => new Request("http://x/", ip === undefined ? {} : { headers: { "CF-Connecting-IP": ip } });
    const a = await clientCounterKey(req("2001:db8:abcd:12::1"), "s", now);
    expect(a).toMatch(/^ip:[0-9a-f]{32}:20330410$/);
    expect(await clientCounterKey(req("2001:db8:abcd:12:9::9"), "s", now)).toBe(a);
    expect(await clientCounterKey(req("2001:db8:abcd:13::1"), "s", now)).not.toBe(a);
    expect(await clientCounterKey(req("2001:db8:abcd:12::1"), "other", now)).not.toBe(a);
    // no salt: an unsalted per-address hash (distinct clients stay distinct), never the shared bucket
    const u = await clientCounterKey(req("1.2.3.4"), null, now);
    expect(u).toMatch(/^ip:u[0-9a-f]{32}:20330410$/);
    expect(await clientCounterKey(req("1.2.3.5"), null, now)).not.toBe(u);
    expect((await clientBucket(req("1.2.3.4"), null)).saltMissing).toBe(true);
    expect((await clientBucket(req("1.2.3.4"), "s")).saltMissing).toBe(false);
    expect(await clientBucket(req(), null)).toEqual({ bucket: "unknown", saltMissing: false });
    expect(await clientCounterKey(req(), "s", now)).toBe("ip:unknown:20330410");
    const xff = new Request("http://x/", { headers: { "X-Forwarded-For": "1.2.3.4" } });
    expect(await clientCounterKey(xff, "s", now)).toBe("ip:unknown:20330410");
    expect(utcDayKey(now + 1000)).toBe("20330411");
    expect(nextUtcMidnight(now)).toBe(Date.parse("2033-04-11T00:00:00.000Z"));
  });
});
