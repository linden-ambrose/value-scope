import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "preact";
import { act } from "preact/test-utils";
import { sampleRanked, sampleResults, sampleSummary } from "../../src/fixtures/sample";
import { ResultSections } from "../../src/view/ResultSections";
import { Notices } from "../../src/view/Notices";
import { ItemCard } from "../../src/view/ItemCard";
import { NOW, fakeClient, st } from "./helpers";

let root: HTMLElement | null = null;
afterEach(() => { if (root) { render(null, root); root.remove(); root = null; } });
const mk = () => { root = document.createElement("div"); document.body.appendChild(root); return root; };
const ids = (c: HTMLElement, sel = ".section-ranked .item") => [...c.querySelectorAll(sel)].map((e) => e.getAttribute("data-product-id"));
const more = (c: HTMLElement) => [...c.querySelectorAll(".section-ranked button")][0] as HTMLButtonElement | undefined;
const ok = (results: unknown, nextCursor: string | null = "c") => ({
  kind: "ok", status: 200, etag: null, retryAfterMs: null, body: { search: sampleSummary("s1", "w"), nextCursor, poll: null, results },
});
const listA = () => sampleResults("s1", { computedAt: "2026-06-01T12:00:00.000Z", ranked: [sampleRanked(1), sampleRanked(2)] });
const listB = () => sampleResults("s1", { computedAt: "2026-06-01T12:00:09.000Z", ranked: [sampleRanked(1, "b1"), sampleRanked(2, "b2")] });
const ui = (r: any, client: any) => <ResultSections results={r} client={client} nowMs={NOW} headingRef={{ current: null }} />;

describe("fix C: result-set identity", () => {
  it("1: no rows from list A render in the first pass after switching to list B (mutation: tag filter removed)", async () => {
    const c = mk();
    const getSearch = vi.fn().mockResolvedValue(ok(sampleResults("s1", { computedAt: listA().computedAt, ranked: [sampleRanked(3), sampleRanked(4)] })));
    await act(async () => { render(ui(listA(), fakeClient({ getSearch })), c); });
    await act(async () => { more(c)!.click(); });
    expect(ids(c)).toEqual(expect.arrayContaining(["rk3", "rk4"]));
    // synchronous re-render, deliberately outside act: effects have not run yet
    render(ui(listB(), fakeClient({ getSearch })), c);
    const now = ids(c);
    expect(now).not.toContain("rk3");
    expect(now).not.toContain("rk4");
    expect(now).toEqual(expect.arrayContaining(["b1", "b2"]));
    expect(now.length).toBe(2);
  });

  it("2: an in-flight load for A resolving after B is shown is ignored", async () => {
    const c = mk();
    let resolve!: (v: unknown) => void;
    const getSearch = vi.fn().mockReturnValue(new Promise((r) => { resolve = r; }));
    await act(async () => { render(ui(listA(), fakeClient({ getSearch })), c); });
    await act(async () => { more(c)!.click(); });
    await act(async () => { render(ui(listB(), fakeClient({ getSearch })), c); });
    await act(async () => { resolve(ok(sampleResults("s1", { computedAt: listA().computedAt, ranked: [sampleRanked(3)] }))); });
    expect(ids(c).sort()).toEqual(["b1", "b2"]);
    expect(c.textContent).not.toContain("Loading");
    expect(c.textContent).not.toContain("The list changed");
  });

  it("3: a poll with the same identity keeps extras and focus", async () => {
    const c = mk();
    const getSearch = vi.fn().mockResolvedValue(ok(sampleResults("s1", { computedAt: listA().computedAt, ranked: [sampleRanked(3)] }), null));
    const client = fakeClient({ getSearch });
    await act(async () => { render(ui(listA(), client), c); });
    await act(async () => { more(c)!.click(); });
    const focused = document.activeElement;
    expect(focused?.getAttribute("data-product-id")).toBe("rk3");
    const same = { ...listA(), counts: { ranked: 5, rankedUnverified: 1, unrankable: 1, total: 7 }, asOf: "2026-06-01T12:30:00.000Z" };
    await act(async () => { render(ui(same, client), c); });
    expect(ids(c)).toContain("rk3");
    expect(document.activeElement).toBe(focused);
  });

  it("4: a response whose identity differs from the requested one is dropped with a note", async () => {
    const c = mk();
    const other = sampleResults("s1", { computedAt: "2026-06-01T13:00:00.000Z", ranked: [sampleRanked(9)] });
    const getSearch = vi.fn().mockResolvedValue(ok(other));
    await act(async () => { render(ui(listA(), fakeClient({ getSearch })), c); });
    await act(async () => { more(c)!.click(); });
    expect(ids(c)).not.toContain("rk9");
    expect(c.textContent).toContain("The list changed; showing the latest");
  });
});

describe("fix A: unknown notice codes", () => {
  const view = (notices: unknown[]) => {
    const c = mk();
    const state = st({ phase: "complete", search: sampleSummary("s1", "w", { notices }), results: sampleResults("s1") });
    render(<Notices state={state} nowMs={NOW} />, c);
    return c;
  };
  it("unknown, missing, non-string and prototype codes get a neutral title and plain-text message", () => {
    const c = view([
      { code: "brand_new", message: "<b>hi</b>" },
      { message: "" },
      { code: 5, message: "five" },
      { code: "constructor", message: "" },
      { code: "__proto__", message: "p" },
    ]);
    const t = c.textContent ?? "";
    expect(t).not.toContain("undefined");
    expect(t).not.toContain("brand_new");
    expect(t).not.toContain("constructor");
    expect(c.querySelector("b")).toBeNull();
    expect(t).toContain("<b>hi</b>");
    expect(t).toContain("Additional information is available for this search.");
    expect(c.querySelectorAll("li.notice").length).toBe(5);
    expect(t).toContain("Notice:");
  });
  it("known code keeps its title", () => {
    expect(view([{ code: "pages_incomplete", message: "" }]).textContent).toContain("Incomplete pages:");
  });
});

describe("fix B: currency wording", () => {
  const card = (currency: unknown) => {
    const c = mk();
    const it = sampleRanked(1) as any;
    render(<ItemCard item={{ ...it, price: { ...it.price, currency } }} nowMs={NOW} />, c);
    return c.textContent ?? "";
  };
  it("USD keeps $ and dollar wording", () => {
    const t = card("USD");
    expect(t).toContain("per $");
    expect(t).toContain("Protein per dollar");
    expect(t).toContain("Product grams per dollar");
  });
  it.each(["EUR", "GBP"])("%s uses per 1 CODE on both lines and no dollar wording", (cur) => {
    const t = card(cur);
    expect(t).toContain(`per 1 ${cur}`);
    expect(t.match(new RegExp(`per 1 ${cur}`, "g"))!.length).toBeGreaterThanOrEqual(2);
    expect(t).not.toMatch(/per \$|g\/\$|dollar/i);
  });
  it.each([null, undefined, "usd", "US", "USDX", 840, {}])("junk currency %j is never USD wording", (cur) => {
    const t = card(cur);
    expect(t).not.toMatch(/per \$|g\/\$|dollar/i);
    expect(t).not.toContain("per 1 ");
  });
});
