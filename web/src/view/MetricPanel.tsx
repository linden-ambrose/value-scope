import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type {
  MetricDirection, MetricItemResult, MetricOperandView, MetricPreset, MetricRankingResponse, MetricRegistryResponse,
} from "@valuescope/contracts";
import type { ApiClient, ApiOutcome } from "../types";
import {
  basisText, directionText, formatMetricNumber, verificationExplain, metricNoticeText, metricReasonText, operandChipText, operandSourceText, safeProductHref,
  showingText, weakestOperandText,
} from "../lib";

export const SAMPLE_METRIC_BANNER =
  "Demo mode: nutrition values are real reference and label data; no marketplace prices are available, so price-based ratios cannot be ranked.";

/** Optional demo-only capability of the offline demo client: the authentic profiles being compared. */
export interface DemoProfile { readonly id: string; readonly title: string; readonly basisNote: string; readonly sourceLabel: string }
export interface DemoProfileSource { getDemoProfiles(): Promise<readonly DemoProfile[]> }
const hasProfiles = (c: object): c is DemoProfileSource => typeof (c as Partial<DemoProfileSource>).getDemoProfiles === "function";

interface OperandOption { readonly key: string; readonly label: string }

type RegistryState =
  | { readonly phase: "loading" }
  | { readonly phase: "error"; readonly message: string }
  | { readonly phase: "ready"; readonly registry: MetricRegistryResponse };
type RankingState =
  | { readonly phase: "idle" }
  | { readonly phase: "loading" }
  | { readonly phase: "error"; readonly message: string }
  | { readonly phase: "ok"; readonly body: MetricRankingResponse };

function failureText(o: ApiOutcome<unknown>): string {
  if (o.kind === "api_error") return `The server could not complete this request (${o.error.message}).`;
  if (o.kind === "network_error") {
    if (o.reason === "offline") return "You appear to be offline, or the server could not be reached.";
    if (o.reason === "timeout") return "The request took too long.";
    if (o.reason === "bad_response") return "The server sent a response that could not be understood.";
  }
  return "The request could not be completed.";
}

function operandOptions(r: MetricRegistryResponse): OperandOption[] {
  const out: OperandOption[] = [];
  const seen = new Set<string>();
  const add = (key: string, label: string): void => {
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ key, label });
  };
  for (const n of r.nutrients) add(n.key, `${n.label} (${n.unit})`);
  for (const o of r.operands) add(o.key, o.label);
  add("price", "Price");
  add("net_mass_g", "Net mass (g)");
  return out;
}

function OperandDetail({ op, labels }: { op: MetricOperandView; labels: ReadonlyMap<string, string> }) {
  const source = operandSourceText(op.source, op.key);
  const label = labels.get(op.key) ?? op.key;
  const hasAmount = op.amount !== null;
  return (
    <li class="metric-operand">
      <span class={`metric-chip metric-chip-${op.verification ?? "none"}`}>
        <span aria-hidden="true">{op.verification === "verified" ? "✓ " : op.verification === null ? "– " : "~ "}</span>
        {operandChipText(op.role, op.verification)}
      </span>{" "}
      <span class="muted">
        {label}
        {hasAmount ? `: ${formatMetricNumber(op.amount as number)} ${op.unit}` : ": not available"}
        {source !== null ? `, ${source}` : ""}
        {basisText(op.basis) !== null ? `, ${basisText(op.basis)}` : ""}
        {op.verification !== null ? ` (${verificationExplain(op.verification)})` : ""}
      </span>
    </li>
  );
}

function ChipsOnly({ op }: { op: MetricOperandView }) {
  const source = operandSourceText(op.source, op.key);
  return (
    <li class="metric-operand">
      <span class={`metric-chip metric-chip-${op.verification ?? "none"}`}>
        <span aria-hidden="true">{op.verification === "verified" ? "✓ " : op.verification === null ? "– " : "~ "}</span>
        {operandChipText(op.role, op.verification)}
      </span>
      {source !== null ? <span class="muted">{`, ${source}`}</span> : null}
    </li>
  );
}

function Row({ item, labels, ranked }: { item: MetricItemResult; labels: ReadonlyMap<string, string>; ranked: boolean }) {
  const p = item.product;
  const href = safeProductHref({ asin: p.asin, productUrl: p.productUrl });
  return (
    <li class={`metric-row ${ranked ? "metric-row-ranked" : "metric-row-unrankable"}`} data-product-id={item.productId}>
      <h5 class="metric-title">{p.title ?? "Untitled product"}</h5>
      {ranked && item.rank !== null && item.value !== null ? (
        <p class="metric-value">
          <span class="rank">{`Rank ${item.rank}`}</span>{": "}
          <strong>{`${formatMetricNumber(item.value)} ${item.unit}`}</strong>
        </p>
      ) : (
        <p class="metric-value">Not rankable</p>
      )}
      {ranked ? <p class="metric-weakest">{weakestOperandText(item.verification)}</p> : null}
      {!ranked ? (
        <ul class="metric-reasons" aria-label="Why this is not rankable">
          {item.reasons.map((r, i) => <li key={`${i}-${r.code}`}>{metricReasonText(r.code)}</li>)}
        </ul>
      ) : null}
      <ul class="metric-operands" aria-label="Operand verification">
        {item.operands.map((op) => (
          ranked ? <OperandDetail key={op.role} op={op} labels={labels} /> : <ChipsOnly key={op.role} op={op} />
        ))}
      </ul>
      {href !== null ? (
        <p>
          <a class="item-link" href={href} target="_blank" rel="noopener noreferrer nofollow">
            View on Amazon (opens Amazon in a new tab)
          </a>
        </p>
      ) : null}
    </li>
  );
}

export interface MetricPanelProps {
  readonly client: ApiClient;
  readonly searchId: string;
  /** True only in `?demo=1` sample mode: shows the synthetic-data banner. Live mode never does. */
  readonly sample?: boolean;
}

export function MetricPanel(props: MetricPanelProps) {
  const { client, searchId } = props;
  const [reg, setReg] = useState<RegistryState>({ phase: "loading" });
  const [num, setNum] = useState("");
  const [den, setDen] = useState("");
  const [dir, setDir] = useState<MetricDirection>("higher_is_better");
  const [rank, setRank] = useState<RankingState>({ phase: "idle" });
  const [regTry, setRegTry] = useState(0);
  const [profiles, setProfiles] = useState<readonly DemoProfile[]>([]);
  const inflight = useRef<AbortController | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    if (client.getMetricRegistry === undefined) return;
    const ctl = new AbortController();
    setReg({ phase: "loading" });
    void client.getMetricRegistry(ctl.signal).then((o) => {
      if (ctl.signal.aborted) return;
      if (o.kind === "ok" || o.kind === "not_modified") {
        const r = o.body;
        setReg({ phase: "ready", registry: r });
        const first: MetricPreset | undefined = r.presets[0];
        const opts = operandOptions(r);
        setNum(first?.numerator ?? opts[0]?.key ?? "");
        setDen(first?.denominator ?? opts.find((x) => x.key === "price")?.key ?? opts[1]?.key ?? "");
        setDir(first?.direction ?? "higher_is_better");
      } else {
        setReg({ phase: "error", message: failureText(o) });
      }
    });
    return () => ctl.abort();
  }, [client, regTry]);

  useEffect(() => {
    // Demo profiles are only ever offered by the demo client and only shown in sample mode.
    if (props.sample !== true || !hasProfiles(client)) { setProfiles([]); return; }
    let live = true;
    void client.getDemoProfiles().then((p) => { if (live) setProfiles(p); }, () => { if (live) setProfiles([]); });
    return () => { live = false; };
  }, [client, props.sample]);

  useEffect(() => () => inflight.current?.abort(), []);
  useEffect(() => {
    // A different search invalidates any shown ranking.
    inflight.current?.abort();
    seq.current += 1;
    setRank({ phase: "idle" });
  }, [searchId]);

  const registry = reg.phase === "ready" ? reg.registry : null;
  const options = useMemo(() => (registry === null ? [] : operandOptions(registry)), [registry]);
  const labels = useMemo(() => new Map(options.map((o) => [o.key, o.label] as const)), [options]);
  const presets = useMemo(
    () => (registry === null ? [] : registry.presets.filter((p) => labels.has(p.numerator) && labels.has(p.denominator))),
    [registry, labels],
  );

  function run(numerator: string, denominator: string, direction: MetricDirection): void {
    if (client.getMetricRanking === undefined) return;
    inflight.current?.abort();
    const ctl = new AbortController();
    inflight.current = ctl;
    const mine = ++seq.current;
    setRank({ phase: "loading" });
    void client.getMetricRanking(searchId, { numerator, denominator, direction }, ctl.signal).then((o) => {
      if (ctl.signal.aborted || mine !== seq.current) return;
      if (o.kind === "ok" || o.kind === "not_modified") setRank({ phase: "ok", body: o.body });
      else setRank({ phase: "error", message: failureText(o) });
    });
  }

  function pickPair(n: string, d: string): void {
    const match = presets.find((p) => p.numerator === n && p.denominator === d);
    if (match !== undefined) setDir(match.direction);
  }

  const same = num !== "" && num === den;
  const ready = reg.phase === "ready";

  return (
    <section class="metric-panel" aria-labelledby="metric-heading">
      <h2 id="metric-heading">Compare by a ratio</h2>
      {props.sample === true ? <p class="metric-sample-banner"><strong>{SAMPLE_METRIC_BANNER}</strong></p> : null}
      {props.sample === true && profiles.length > 0 ? (
        <div class="metric-profiles">
          <h3>Products being compared</h3>
          <ul aria-label="Demo profiles">
            {profiles.map((p) => <li key={p.id}><strong>{p.title}</strong>{`: ${p.basisNote}; ${p.sourceLabel}`}</li>)}
          </ul>
        </div>
      ) : null}
      <p class="hint">Pick two figures to divide, such as magnesium per dollar. Each figure shows how well it is verified.</p>

      {reg.phase === "loading" ? <p role="status" aria-live="polite">Loading available ratios...</p> : null}
      {reg.phase === "error" ? (
        <div role="alert">
          <p>{`Ratios are not available right now. ${reg.message}`}</p>
          <button type="button" onClick={() => setRegTry((n) => n + 1)}>Try again</button>
        </div>
      ) : null}

      {ready ? (
        <>
          {presets.length > 0 ? (
            <div class="metric-presets" role="group" aria-label="Quick picks">
              {presets.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  class="chip"
                  onClick={() => { setNum(p.numerator); setDen(p.denominator); setDir(p.direction); run(p.numerator, p.denominator, p.direction); }}
                >
                  {p.label}
                </button>
              ))}
            </div>
          ) : null}
          <form
            class="metric-form"
            onSubmit={(e) => { e.preventDefault(); if (!same && num !== "" && den !== "") run(num, den, dir); }}
          >
            <div class="form-row">
              <div>
                <label for="metric-numerator">Top figure (numerator)</label>
                <select
                  id="metric-numerator"
                  value={num}
                  onChange={(e) => { const v = (e.currentTarget as HTMLSelectElement).value; setNum(v); pickPair(v, den); }}
                >
                  {options.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
                </select>
              </div>
              <div>
                <label for="metric-denominator">Bottom figure (denominator)</label>
                <select
                  id="metric-denominator"
                  value={den}
                  onChange={(e) => { const v = (e.currentTarget as HTMLSelectElement).value; setDen(v); pickPair(num, v); }}
                >
                  {options.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
                </select>
              </div>
            </div>
            <fieldset class="metric-direction">
              <legend>Which result is best?</legend>
              {(["higher_is_better", "lower_is_better"] as const).map((d) => (
                <label key={d} class="metric-radio">
                  <input type="radio" name="metric-direction" value={d} checked={dir === d} onChange={() => setDir(d)} />
                  {" "}{directionText(d)}
                </label>
              ))}
            </fieldset>
            {same ? <p id="metric-same-hint" class="hint">Choose two different figures.</p> : null}
            <button type="submit" disabled={same || num === "" || den === ""} aria-describedby={same ? "metric-same-hint" : undefined}>
              Rank by this ratio
            </button>
          </form>
        </>
      ) : null}

      <div class="metric-results" aria-busy={rank.phase === "loading"}>
        <p role="status" aria-live="polite" class="metric-status">
          {rank.phase === "loading" ? "Calculating ranking..." : ""}
          {rank.phase === "ok" && rank.body.ranked.length === 0 ? "No products could be ranked for this ratio." : ""}
          {rank.phase === "ok" && rank.body.ranked.length > 0
            ? `${rank.body.counts.ranked} ranked, ${rank.body.counts.unrankable} not rankable, of ${rank.body.counts.total} products.`
            : ""}
        </p>
        {rank.phase === "error" ? <p role="alert">{`The ranking could not be loaded. ${rank.message}`}</p> : null}
        {rank.phase === "ok" ? <MetricResults body={rank.body} labels={labels} /> : null}
      </div>
    </section>
  );
}

function MetricResults({ body, labels }: { body: MetricRankingResponse; labels: ReadonlyMap<string, string> }) {
  return (
    <div class="metric-body">
      <h3 id="metric-result-heading">{body.metric.label}</h3>
      <p class="muted">{`${directionText(body.metric.direction)}. Unit: ${body.metric.unit}.`}</p>
      {body.notices.length > 0 ? (
        <ul class="metric-notices" aria-label="Notices">
          {body.notices.map((n, i) => <li key={`${i}-${n.code}`} class="notice">{metricNoticeText(n.code, n.message)}</li>)}
        </ul>
      ) : null}
      {body.ranked.length > 0 ? (
        <>
          <h4 class="metric-section-title">Ranked</h4>
          <ol class="item-list metric-list" aria-label="Ranked products">
            {body.ranked.map((it) => <Row key={it.productId} item={it} labels={labels} ranked />)}
          </ol>
        </>
      ) : null}
      {body.counts.ranked > body.ranked.length ? (
        <p class="hint metric-showing">{showingText(body.ranked.length, body.counts.ranked, "ranked products")}</p>
      ) : null}
      {body.unrankable.length > 0 ? (
        <>
          <h4 class="metric-section-title">Not rankable</h4>
          <ul class="item-list metric-list" aria-label="Not rankable products">
            {body.unrankable.map((it) => <Row key={it.productId} item={it} labels={labels} ranked={false} />)}
          </ul>
        </>
      ) : null}
      {body.counts.unrankable > body.unrankable.length ? (
        <p class="hint metric-showing">
          {showingText(body.unrankable.length, body.counts.unrankable, "products that are not rankable")}
        </p>
      ) : null}
    </div>
  );
}
