// Hand-written fake HttpClient for adapter tests: no network, records every request, scripted replies.
import type { ProviderError, ProviderResult } from "../../../../src/internal/providers";
import type { HttpClient, HttpRequest, HttpResponse } from "../../../../src/providers/http-types";

export type Reply =
  | { readonly status: number; readonly body: string; readonly retryAfterMs?: number | null }
  | { readonly error: ProviderError }
  | { readonly throws: true };

export interface FakeHttp {
  readonly client: HttpClient;
  readonly requests: HttpRequest[];
}

export function createFakeHttp(handler: (req: HttpRequest, n: number) => Reply): FakeHttp {
  const requests: HttpRequest[] = [];
  const client: HttpClient = {
    async request(req): Promise<ProviderResult<HttpResponse>> {
      requests.push(req);
      const r = handler(req, requests.length);
      if ("throws" in r) throw new Error("fake transport blew up with SECRET-LEAK-CHECK");
      if ("error" in r) return { ok: false, error: r.error };
      return { ok: true, value: { status: r.status, body: r.body, retryAfterMs: r.retryAfterMs ?? null } };
    },
  };
  return { client, requests };
}

export const live = { aborted: false } as const;
