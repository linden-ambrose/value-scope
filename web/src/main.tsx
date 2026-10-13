import { render } from "preact";
import { App, isDemoMode } from "./App";
import { createApiClient } from "./api/client";
import "./styles.css";

async function boot(): Promise<void> {
  const root = document.getElementById("app");
  if (root === null) return;
  const demo = isDemoMode(window.location.search);
  let client;
  if (demo) {
    const { createDemoClient } = await import("./fixtures/sample");
    client = createDemoClient();
  } else {
    client = createApiClient();
  }
  render(<App client={client} demo={demo} />, root);
}

void boot();
