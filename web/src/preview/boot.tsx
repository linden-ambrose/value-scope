// PRIVATE PREVIEW entry (vite build --mode preview). Renders the synthetic preview ONLY on a loopback host; anywhere else it
// fails closed to a locked notice and never constructs the fixture client.
import { render } from "preact";
import { App } from "../App";
import { createPreviewClient } from "./client";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK.has(hostname.toLowerCase()) || /^127(?:\.\d{1,3}){3}$/.test(hostname);
}

export function PreviewLocked() {
  return (
    <main id="main" class="page locked">
      <h1>Preview locked</h1>
      <p>This is a private preview build. It only runs on this computer (a loopback address such as localhost).</p>
    </main>
  );
}

export function PreviewBanner() {
  return (
    <div class="preview-banner" role="note">
      <strong>Synthetic preview data.</strong> Every product here is invented for local review. Not real listings, labels or prices.
    </div>
  );
}

function ensureNoindex(): void {
  let m = document.head.querySelector('meta[name="robots"]');
  if (m === null) {
    m = document.createElement("meta");
    m.setAttribute("name", "robots");
    document.head.appendChild(m);
  }
  m.setAttribute("content", "noindex, nofollow");
}

export function boot(root: HTMLElement, hostname: string = window.location.hostname): void {
  ensureNoindex();
  if (!isLoopbackHost(hostname)) {
    render(<PreviewLocked />, root);
    return;
  }
  render(<App client={createPreviewClient()} preview banner={<PreviewBanner />} />, root);
}
