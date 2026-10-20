// ValueScope brand. The eye mark is redrawn from the reference logo (website_images/, not shipped): an almond eye made of
// two quadratic lids, an iris ellipse clipped at the lids, a "$" pupil and four round-capped tick marks, all teal #1D9E75.
// Geometry was sampled from the 2720x1280 reference and re-centred on the eye (units are reference pixels).

/** Shared geometry, also used by public/favicon.svg (kept in sync by test/brand). */
export const MARK_VIEWBOX = "-540 -336 1080 672";
export const MARK_PATHS = {
  ticks: "M0 -315V-234M0 234V315M-519 0H-438M438 0H519",
  lids: "M-352 0Q0 -292 352 0Q0 292 -352 0Z",
  iris: "M-45.5 -143.6A146 151 0 0 0 -45.5 143.6M45.5 -143.6A146 151 0 0 1 45.5 143.6",
  dollarS: "M33 -32C27 -41 15 -44 0 -44C-19 -44 -32 -35 -32 -21C-32 -6 -18 -1 0 2C19 5 35 10 35 26C35 40 21 46 0 46C-17 46 -31 39 -35 25",
  dollarBar: "M0 -56V60",
} as const;
export const TEAL = "#1D9E75";

export function LogoMark(props: { readonly class?: string }) {
  return (
    <svg class={props.class ?? "logo-mark"} viewBox={MARK_VIEWBOX} aria-hidden="true" focusable="false">
      <g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">
        <path d={MARK_PATHS.ticks} stroke-width="22" />
        <path d={MARK_PATHS.lids} stroke-width="22" />
        <path d={MARK_PATHS.iris} stroke-width="22" />
        <path d={MARK_PATHS.dollarS} stroke-width="15" />
        <path d={MARK_PATHS.dollarBar} stroke-width="11" stroke-linecap="butt" />
      </g>
    </svg>
  );
}

/** Mark + two-tone wordmark: "Value" in charcoal (light in dark mode) and "Scope" in teal. */
export function Logo(props: { readonly size?: "sm" | "lg" }) {
  return (
    <span class={`logo logo-${props.size ?? "sm"}`}>
      <LogoMark />
      <span class="wordmark">
        <span class="wordmark-value">Value</span>
        <span class="wordmark-scope">Scope</span>
      </span>
    </span>
  );
}
