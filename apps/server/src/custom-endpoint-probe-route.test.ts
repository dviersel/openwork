import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startServer } from "./server.js";
import type { ServerConfig } from "./types.js";

const CLIENT_TOKEN = "owt_probe_client";
const HOST_TOKEN = "owt_probe_host";
const roots: string[] = [];
const stops: Array<() => void | Promise<void>> = [];

async function createTempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "openwork-probe-route-"));
  roots.push(root);
  process.env.OPENWORK_RUNTIME_DB = join(root, "runtime.sqlite");
  return root;
}

// Copied field-for-field from runtime-config-global-providers.test.ts.
// `satisfies` (not `as`) — the no-typecast constraint binds tests too, and a
// truncated literal will not typecheck against ServerConfig.
function serverConfig(root: string): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    configPath: join(root, "server.json"),
    token: CLIENT_TOKEN,
    hostToken: HOST_TOKEN,
    approval: { mode: "auto", timeoutMs: 1000 },
    corsOrigins: ["*"],
    workspaces: [{ id: "ws_1", name: "Workspace", path: root, preset: "starter", workspaceType: "local" }],
    authorizedRoots: [root],
    readOnly: false,
    startedAt: Date.now(),
    tokenSource: "cli",
    hostTokenSource: "cli",
    logFormat: "pretty",
    logRequests: false,
  } satisfies ServerConfig;
}

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("POST /provider-endpoint/probe", () => {
  test("rejects a client token, because the credential must not cross a client boundary", async () => {
    const root = await createTempRoot();
    const server = await startServer(serverConfig(root));
    stops.push(() => server.stop());
    const base = `http://127.0.0.1:${server.port}`;

    const response = await fetch(`${base}/provider-endpoint/probe`, {
      method: "POST",
      headers: { authorization: `Bearer ${CLIENT_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ dialect: "anthropic", baseUrl: "https://gw.example/v1", authScheme: "bearer" }),
    });
    expect(response.status).toBe(401);
  });

  test("rejects a payload with an unknown dialect", async () => {
    const root = await createTempRoot();
    const server = await startServer(serverConfig(root));
    stops.push(() => server.stop());
    const base = `http://127.0.0.1:${server.port}`;

    const response = await fetch(`${base}/provider-endpoint/probe`, {
      method: "POST",
      headers: { "x-openwork-host-token": HOST_TOKEN, "content-type": "application/json" },
      body: JSON.stringify({ dialect: "bedrock", baseUrl: "https://gw.example/v1", authScheme: "bearer" }),
    });
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.code).toBe("invalid_payload");
  });

  test("rejects a payload with no base URL", async () => {
    const root = await createTempRoot();
    const server = await startServer(serverConfig(root));
    stops.push(() => server.stop());
    const base = `http://127.0.0.1:${server.port}`;

    const response = await fetch(`${base}/provider-endpoint/probe`, {
      method: "POST",
      headers: { "x-openwork-host-token": HOST_TOKEN, "content-type": "application/json" },
      body: JSON.stringify({ dialect: "anthropic", baseUrl: "  ", authScheme: "bearer" }),
    });
    expect(response.status).toBe(400);
  });

  test("returns a probe result for a reachable gateway", async () => {
    const root = await createTempRoot();
    const server = await startServer(serverConfig(root));
    stops.push(() => server.stop());
    const base = `http://127.0.0.1:${server.port}`;

    const upstream = Bun.serve({
      port: 0,
      fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/v1/models") {
          return Response.json({ data: [{ id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" }] });
        }
        return new Response("not found", { status: 404 });
      },
    });
    stops.push(() => upstream.stop(true));

    const response = await fetch(`${base}/provider-endpoint/probe`, {
      method: "POST",
      headers: { "x-openwork-host-token": HOST_TOKEN, "content-type": "application/json" },
      body: JSON.stringify({
        dialect: "anthropic",
        baseUrl: `http://127.0.0.1:${upstream.port}/v1`,
        authScheme: "bearer",
        credential: "secret-value",
      }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ok).toBe(true);
    expect(body.models.map((model: { id: string }) => model.id)).toEqual(["claude-sonnet-4-5"]);
  });
});
