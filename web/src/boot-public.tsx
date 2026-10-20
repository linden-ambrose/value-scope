import { render } from "preact";
import { App } from "./App";
import { createApiClient } from "./api/client";

export function boot(root: HTMLElement): void {
  render(<App client={createApiClient()} />, root);
}
