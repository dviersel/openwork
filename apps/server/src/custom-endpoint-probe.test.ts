import { describe, expect, test } from "bun:test";
import {
  customEndpointProbeHeaders,
  probeCustomEndpoint,
  type CustomEndpointProbeInput,
} from "./custom-endpoint-probe.js";

const BASE = "https://gw.corp.example/anthropic/v1";

function input(overrides: Partial<CustomEndpointProbeInput> = {}): CustomEndpointProbeInput {
  return {
    dialect: "anthropic",
    baseUrl: BASE,
    authScheme: "bearer",
    authHeaderName: null,
    credential: "secret-value",
    headers: { "X-Corp-Tenant": "applab" },
    ...overrides,
  };
}

const catalog = async () => ({
  "claude-sonnet-4-5": { reasoning: true, limit: { context: 200000, output: 64000 } },
});

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("customEndpointProbeHeaders", () => {
  test("anthropic always sends the api version alongside the credential", () => {
    expect(customEndpointProbeHeaders(input())).toEqual({
      "X-Corp-Tenant": "applab",
      "anthropic-version": "2023-06-01",
      Authorization: "Bearer secret-value",
    });
  });

  test("x-api-key places the credential in its own header", () => {
    expect(customEndpointProbeHeaders(input({ authScheme: "x-api-key" }))["x-api-key"]).toBe("secret-value");
  });

  test("custom-header uses the named header and sends no other credential", () => {
    const headers = customEndpointProbeHeaders(
      input({ authScheme: "custom-header", authHeaderName: "X-Corp-Token" }),
    );
    expect(headers["X-Corp-Token"]).toBe("secret-value");
    expect(headers.Authorization).toBeUndefined();
    expect(headers["x-api-key"]).toBeUndefined();
  });

  test("the openai dialect sends no anthropic version header", () => {
    expect(customEndpointProbeHeaders(input({ dialect: "openai" }))["anthropic-version"]).toBeUndefined();
  });
});

describe("probeCustomEndpoint", () => {
  test("returns catalog-enriched models when the gateway lists them", async () => {
    const result = await probeCustomEndpoint(input(), {
      fetchImpl: async (url) => {
        expect(url).toBe(`${BASE}/models`);
        return jsonResponse(200, {
          data: [{ id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" }],
        });
      },
      catalog,
    });
    expect(result.ok).toBe(true);
    expect(result.detail).toBe("Found 1 model.");
    expect(result.models).toEqual([{
      id: "claude-sonnet-4-5",
      name: "Claude Sonnet 4.5",
      catalog: { reasoning: true, limit: { context: 200000, output: 64000 } },
    }]);
  });

  test("leaves catalog null for a model the catalog does not know", async () => {
    const result = await probeCustomEndpoint(input(), {
      fetchImpl: async () => jsonResponse(200, { data: [{ id: "corp-sonnet" }] }),
      catalog,
    });
    expect(result.models).toEqual([{ id: "corp-sonnet", name: null, catalog: null }]);
  });

  test("falls back to the messages endpoint when the gateway has no model list", async () => {
    const calls: string[] = [];
    const result = await probeCustomEndpoint(input(), {
      fetchImpl: async (url) => {
        calls.push(url);
        if (url.endsWith("/models")) return jsonResponse(404, { error: "no such route" });
        return jsonResponse(400, { error: { type: "invalid_request_error" } });
      },
      catalog,
    });
    expect(calls).toEqual([`${BASE}/models`, `${BASE}/messages`]);
    expect(result.ok).toBe(true);
    expect(result.detail).toBe("Reachable. This gateway has no model list — add model ids by hand.");
    expect(result.models).toEqual([]);
  });

  test("treats 200 from the messages fallback as reachable too", async () => {
    const result = await probeCustomEndpoint(input(), {
      fetchImpl: async (url) =>
        url.endsWith("/models") ? jsonResponse(500, {}) : jsonResponse(200, {}),
      catalog,
    });
    expect(result.ok).toBe(true);
  });

  test("reports an auth failure without falling through to the messages fallback", async () => {
    const calls: string[] = [];
    const result = await probeCustomEndpoint(input(), {
      fetchImpl: async (url) => {
        calls.push(url);
        if (url.endsWith("/models")) return jsonResponse(401, { error: "unauthorized" });
        // Without the short-circuit the fallback lands here and would report
        // success — which is exactly what must never happen.
        return jsonResponse(400, { error: { type: "invalid_request_error" } });
      },
      catalog,
    });
    expect(calls).toEqual([`${BASE}/models`]);
    expect(result.ok).toBe(false);
    expect(result.detail).toBe("Authentication failed (HTTP 401). Check the credential.");
  });

  test("reports 403 as an auth failure without falling through", async () => {
    const calls: string[] = [];
    const result = await probeCustomEndpoint(input(), {
      fetchImpl: async (url) => {
        calls.push(url);
        if (url.endsWith("/models")) return jsonResponse(403, {});
        return jsonResponse(400, {});
      },
      catalog,
    });
    expect(calls).toEqual([`${BASE}/models`]);
    expect(result.ok).toBe(false);
    expect(result.detail).toBe("Authentication failed (HTTP 403). Check the credential.");
  });

  test("explains a 404 in terms of the version segment, which is the usual mistake", async () => {
    const result = await probeCustomEndpoint(input({ dialect: "openai" }), {
      fetchImpl: async () => jsonResponse(404, {}),
      catalog,
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toBe(
      "Not found (HTTP 404). Check the base URL — {base}/chat/completions must be the completions endpoint, so a /v1 segment may be missing or extra.",
    );
  });

  test("does not use the messages fallback for the openai dialect", async () => {
    const calls: string[] = [];
    const result = await probeCustomEndpoint(input({ dialect: "openai" }), {
      fetchImpl: async (url) => { calls.push(url); return jsonResponse(500, {}); },
      catalog,
    });
    expect(calls).toEqual([`${BASE}/models`]);
    expect(result.ok).toBe(false);
    expect(result.detail).toBe("HTTP 500 from the gateway.");
  });

  test("surfaces a network error as a failure rather than throwing", async () => {
    const result = await probeCustomEndpoint(input({ dialect: "openai" }), {
      fetchImpl: async () => { throw new Error("getaddrinfo ENOTFOUND gw.corp.example"); },
      catalog,
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toBe("getaddrinfo ENOTFOUND gw.corp.example");
  });

  test("trims a trailing slash so the joined path has no double slash", async () => {
    const calls: string[] = [];
    await probeCustomEndpoint(input({ baseUrl: `${BASE}/` }), {
      fetchImpl: async (url) => { calls.push(url); return jsonResponse(200, { data: [] }); },
      catalog,
    });
    expect(calls).toEqual([`${BASE}/models`]);
  });

  test("pluralizes the model count", async () => {
    const result = await probeCustomEndpoint(input(), {
      fetchImpl: async () => jsonResponse(200, { data: [{ id: "a" }, { id: "b" }] }),
      catalog,
    });
    expect(result.detail).toBe("Found 2 models.");
  });
});
