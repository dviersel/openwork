# Custom Model Endpoints Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a user add, test, edit, and remove a custom Anthropic- or OpenAI-compatible model endpoint (a corporate LLM gateway) from the OpenWork app, applying to every workspace.

**Architecture:** A custom endpoint is an OpenCode provider entry stored in `openwork-server`'s engine-global runtime provider map under the reserved key prefix `cep_`, mirroring how cloud imports own `lpr_`. The provider map is the only source of truth — the UI lists, edits, and removes by reading it back. The credential lives in the user env store and is referenced from the entry as `{env:KEY}`, so nothing secret is written to `runtime-opencode-config.json`. Reachability testing runs server-side because a corporate gateway will not send CORS headers.

**Tech Stack:** TypeScript, React, `@opencode-ai/sdk` types, Bun test (`apps/server`, `apps/app`), `node:test` (`evals/packages/*`), Vitest (`evals/specs`), pnpm workspaces.

**Spec:** `docs/superpowers/specs/2026-08-21-custom-model-endpoints-design.md`

## Global Constraints

- **pnpm only.** Never npm or yarn.
- **No `any`, no typecasts, no `as`** unless 100% necessary. Prefer type guards (`isRecord`) — this codebase uses them everywhere.
- **Bare `fetch` is banned in `apps/server/src`.** `apps/server/src/no-bare-fetch.test.ts` fails the build on any bare reference, including `fetchImpl ?? fetch`. Use `externalFetch` from `./server-fetch.js` for outbound gateway traffic, `loopbackFetch` for 127.0.0.1/engine traffic. In tests, always pass an injected fetch.
- **Server imports use the `.js` extension** (`./server-fetch.js`), even for `.ts` sources.
- **Smallest possible diff, then make it smaller.** No unrelated refactoring. Do not touch the Ollama card.
- **Reserved env prefixes:** an env key must satisfy `isValidEnvKey` and must not start with `OPENWORK_` or `OPENCODE_` (`apps/server/src/env-file.ts`).
- **Reserved provider key prefixes:** `lpr_` and `openwork` belong to the cloud-import system and are swept by `sweepOrphanCloudProvidersFromConfig`. Never emit them. This feature owns `cep_`.
- **Commit style:** plain Conventional Commits, no emoji — matches every commit on `dev` (e.g. `feat(providers): …`). No `Co-Authored-By` trailers.
- **i18n:** add English keys to `apps/app/src/i18n/locales/en.ts` only. The `t()` fallback chain is target locale → English → key, and translations are handled separately per `TRANSLATIONS.md`.
- **Auth scheme × dialect matrix** (copied verbatim from the spec — every task that touches auth must honor it):
  - `anthropic` dialect: `x-api-key` → `options.apiKey`; `bearer` → `options.authToken`; `custom-header` → `options.headers[name]`, with **no** `apiKey` and **no** `authToken`.
  - `openai` dialect: `x-api-key` is **not offered**; `bearer` → `options.apiKey` (Bearer is native); `custom-header` → `options.headers[name]`, with no `apiKey`.
- **A new credential requires a stack restart, not a reload.** `{env:VAR}` is substituted by the engine using its own `process.env`, which is fixed at spawn. `client.reloadEngine()` rebuilds the engine *instance* and does **not** respawn the process, so a freshly written env var is invisible to a running engine. The only path that actually applies it is `handleApplyEnvironmentChanges` (`apps/app/src/react-app/shell/settings-route.tsx:2063`), which respawns the local stack via `engineStart(...)` and reconnects. It is desktop-only and refuses while `activeReloadBlockingSessions` is non-empty. Every flow that writes a credential must route through it — see Task 9 Step 3.
- **The provider entry never declares `env: [...]`.** Declaring it makes `syncManagedProviderAuth` deliver the credential as `{ type: "api", key }` (i.e. `x-api-key`), which is wrong for two of the three auth schemes.

---

## Before you start

The repo has no `node_modules` checked out. From the repo root:

```bash
pnpm install
```

Verify the baseline is green before changing anything:

```bash
cd apps/server && bun --conditions=development test 2>&1 | tail -20
cd ../app && bun test --isolate tests/ 2>&1 | tail -20
```

Work on branch `feat/custom-model-endpoints` (already created; the spec is committed there).

## File structure

**New — pure logic (carries the unit tests):**
- `apps/app/src/react-app/domains/connections/provider-auth/custom-endpoint-config.ts` — draft types, id/env-key derivation, `ProviderConfig` builder, inverse parser, validation. No React, no I/O.
- `apps/app/src/react-app/domains/connections/provider-auth/custom-endpoint-actions.ts` — list/save/remove orchestration against an injected client interface. No React.
- `apps/server/src/custom-endpoint-probe.ts` — reachability probe + models.dev catalog enrichment, injectable fetch.
- `apps/server/src/engine-env.ts` — merges the user env store into the engine spawn environment.

**New — UI:**
- `apps/app/src/react-app/domains/connections/provider-auth/custom-endpoint-form-state.ts` — pure state transitions for the form, so its behavior is testable without a DOM.
- `apps/app/src/react-app/domains/connections/provider-auth/custom-endpoint-form.tsx` — the React shell. Its own file because `provider-auth-modal.tsx` is already 1094 lines.

**New — test fixtures and specs:**
- `evals/packages/testkit/src/anthropic-gateway.ts` — in-process Anthropic-dialect stub gateway.
- `evals/specs/custom-endpoint-openai-dialect.e2e.test.ts`
- `evals/specs/custom-endpoint-anthropic-dialect.e2e.test.ts`

**Modified:**
- `apps/server/src/server.ts` — one new route.
- `apps/server/src/cli.ts`, `apps/server/src/embedded.ts` — use `engine-env.ts`.
- `apps/app/src/app/lib/openwork-server.ts` — three client methods.
- `apps/app/src/react-app/domains/connections/provider-auth/store.ts` — thin delegating methods.
- `apps/app/src/react-app/domains/connections/provider-auth/provider-auth-modal.tsx` — a `custom` view.
- `apps/app/src/react-app/domains/settings/pages/ai-view.tsx` — Edit action for `cep_*` rows.
- `apps/app/src/i18n/locales/en.ts` — strings.
- `evals/packages/testkit/src/index.ts` — export the new fixture.

---

### Task 1: Anthropic-dialect stub gateway fixture

An in-process HTTP server that speaks enough of the Anthropic API to prove a custom endpoint end to end, and records the headers it received. Nothing in the repo speaks this dialect today. Built first because Task 2 needs it.

Model it on the LiteLLM upstream witness in `evals/packages/testkit/src/litellm.ts:380-475` — same `node:http` + `server.listen(0, "127.0.0.1")` shape.

**Files:**
- Create: `evals/packages/testkit/src/anthropic-gateway.ts`
- Modify: `evals/packages/testkit/src/index.ts`
- Test: `evals/packages/testkit/test/anthropic-gateway.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  ```ts
  export interface AnthropicGatewayRequest {
    sequence: number;
    path: string;
    model: string;
    headers: Record<string, string>;
    bodyText: string;
  }
  export interface AnthropicGatewayHandle extends AsyncDisposable {
    baseUrl: string;              // e.g. "http://127.0.0.1:54321/v1"
    requests(): AnthropicGatewayRequest[];
    close(): Promise<void>;
  }
  export function startAnthropicGateway(input: {
    modelId: string;
    modelName: string;
    reply: string;
    expectHeader: { name: string; value: string };
    exposeModelList?: boolean;    // default true
  }): Promise<AnthropicGatewayHandle>;
  ```

- [ ] **Step 1: Write the failing test**

Create `evals/packages/testkit/test/anthropic-gateway.test.ts`:

```ts
import assert from "node:assert/strict";
import test from "node:test";
import { startAnthropicGateway } from "../src/anthropic-gateway.ts";

const MODEL_ID = "claude-sonnet-4-5";

test("lists models and answers messages when the expected header is present", async () => {
  const gateway = await startAnthropicGateway({
    modelId: MODEL_ID,
    modelName: "Claude Sonnet 4.5",
    reply: "gateway reached",
    expectHeader: { name: "x-corp-token", value: "secret-value" },
  });
  try {
    const list = await fetch(`${gateway.baseUrl}/models`, {
      headers: { "x-corp-token": "secret-value" },
    });
    assert.equal(list.status, 200);
    const listBody = await list.json();
    assert.deepEqual(listBody.data.map((entry: { id: string }) => entry.id), [MODEL_ID]);

    const message = await fetch(`${gateway.baseUrl}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-corp-token": "secret-value" },
      body: JSON.stringify({ model: MODEL_ID, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(message.status, 200);
    const messageBody = await message.json();
    assert.equal(messageBody.content[0].text, "gateway reached");

    const recorded = gateway.requests();
    assert.equal(recorded.length, 2);
    assert.equal(recorded[1].model, MODEL_ID);
    assert.equal(recorded[1].headers["x-corp-token"], "secret-value");
  } finally {
    await gateway.close();
  }
});

test("rejects a request without the expected header", async () => {
  const gateway = await startAnthropicGateway({
    modelId: MODEL_ID,
    modelName: "Claude Sonnet 4.5",
    reply: "gateway reached",
    expectHeader: { name: "x-corp-token", value: "secret-value" },
  });
  try {
    const response = await fetch(`${gateway.baseUrl}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL_ID, messages: [] }),
    });
    assert.equal(response.status, 401);
    assert.equal(gateway.requests().length, 1);
  } finally {
    await gateway.close();
  }
});

test("an empty POST body is rejected with 400 before inference", async () => {
  const gateway = await startAnthropicGateway({
    modelId: MODEL_ID,
    modelName: "Claude Sonnet 4.5",
    reply: "gateway reached",
    expectHeader: { name: "x-corp-token", value: "secret-value" },
  });
  try {
    const response = await fetch(`${gateway.baseUrl}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-corp-token": "secret-value" },
      body: "{}",
    });
    assert.equal(response.status, 400);
  } finally {
    await gateway.close();
  }
});

test("hides the model list when exposeModelList is false", async () => {
  const gateway = await startAnthropicGateway({
    modelId: MODEL_ID,
    modelName: "Claude Sonnet 4.5",
    reply: "gateway reached",
    expectHeader: { name: "x-corp-token", value: "secret-value" },
    exposeModelList: false,
  });
  try {
    const response = await fetch(`${gateway.baseUrl}/models`, {
      headers: { "x-corp-token": "secret-value" },
    });
    assert.equal(response.status, 404);
  } finally {
    await gateway.close();
  }
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd evals && node --test packages/testkit/test/anthropic-gateway.test.ts`
Expected: FAIL — cannot resolve `../src/anthropic-gateway.ts`.

- [ ] **Step 3: Implement the fixture**

Create `evals/packages/testkit/src/anthropic-gateway.ts`:

```ts
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface AnthropicGatewayRequest {
  sequence: number;
  path: string;
  model: string;
  headers: Record<string, string>;
  bodyText: string;
}

export interface AnthropicGatewayHandle extends AsyncDisposable {
  baseUrl: string;
  requests(): AnthropicGatewayRequest[];
  close(): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function writeJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json" });
  response.end(text);
}

function headerMap(message: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(message.headers)) {
    if (typeof value === "string") headers[name.toLowerCase()] = value;
    else if (Array.isArray(value)) headers[name.toLowerCase()] = value.join(", ");
  }
  return headers;
}

async function readBody(request: IncomingMessage): Promise<string> {
  request.setEncoding("utf8");
  let text = "";
  for await (const chunk of request) text += chunk;
  return text;
}

export async function startAnthropicGateway(input: {
  modelId: string;
  modelName: string;
  reply: string;
  expectHeader: { name: string; value: string };
  exposeModelList?: boolean;
}): Promise<AnthropicGatewayHandle> {
  const exposeModelList = input.exposeModelList ?? true;
  const expectedName = input.expectHeader.name.toLowerCase();
  const recorded: AnthropicGatewayRequest[] = [];
  let sequence = 0;

  const server: Server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const headers = headerMap(request);
      const bodyText = request.method === "POST" ? await readBody(request) : "";
      let body: unknown = null;
      try { body = bodyText ? JSON.parse(bodyText) : null; } catch { body = null; }
      const model = isRecord(body) && typeof body.model === "string" ? body.model : "";
      sequence += 1;
      recorded.push({ sequence, path: url.pathname, model, headers, bodyText });

      if (headers[expectedName] !== input.expectHeader.value) {
        writeJson(response, 401, { type: "error", error: { type: "authentication_error", message: "missing or wrong credential" } });
        return;
      }

      if (request.method === "GET" && url.pathname.endsWith("/models")) {
        if (!exposeModelList) {
          writeJson(response, 404, { type: "error", error: { type: "not_found_error", message: "no model list" } });
          return;
        }
        writeJson(response, 200, {
          data: [{ id: input.modelId, display_name: input.modelName, type: "model" }],
          has_more: false,
        });
        return;
      }

      if (request.method === "POST" && url.pathname.endsWith("/messages")) {
        // Anthropic rejects a body with no model/messages before doing any
        // inference. The probe's token-free fallback depends on this.
        if (!isRecord(body) || typeof body.model !== "string" || !Array.isArray(body.messages)) {
          writeJson(response, 400, { type: "error", error: { type: "invalid_request_error", message: "model and messages are required" } });
          return;
        }
        writeJson(response, 200, {
          id: `msg_openwork_${sequence}`,
          type: "message",
          role: "assistant",
          model,
          content: [{ type: "text", text: input.reply }],
          stop_reason: "end_turn",
          usage: { input_tokens: 8, output_tokens: 8 },
        });
        return;
      }

      writeJson(response, 404, { type: "error", error: { type: "not_found_error", message: "not found" } });
    })();
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Anthropic gateway stub did not bind a TCP port."));
        return;
      }
      resolve(address.port);
    });
  });

  const close = () => new Promise<void>((resolve) => { server.close(() => resolve()); });

  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests: () => [...recorded],
    close,
    async [Symbol.asyncDispose]() { await close(); },
  };
}
```

- [ ] **Step 4: Export it from the testkit index**

Add to `evals/packages/testkit/src/index.ts`, keeping the list alphabetical (it currently runs `app`, `brief`, `eventually`, `faults`, `link`, `litellm`, …):

```ts
export * from "./anthropic-gateway.ts";
```

Place it immediately after `export * from "./app.ts";`.

- [ ] **Step 5: Run the test to verify it passes**

Run: `cd evals && node --test packages/testkit/test/anthropic-gateway.test.ts`
Expected: PASS, 4 tests.

- [ ] **Step 6: Commit**

```bash
git add evals/packages/testkit/src/anthropic-gateway.ts evals/packages/testkit/src/index.ts evals/packages/testkit/test/anthropic-gateway.test.ts
git commit -m "test(evals): add an Anthropic-dialect stub gateway fixture"
```

---

### Task 2: SPIKE — does the engine honor a model entry's `id` as the upstream id?

This is the spec's one open risk and it decides whether `wireId` exists in Task 3. **Output is an answer, not code.** Everything you build here is throwaway — do not commit any of it except the spec update in Step 6.

The question: when a provider entry declares `"models": { "display-id": { "id": "wire-id", … } }`, which of the two strings reaches the gateway in the request body's `model` field?

**Files:**
- Modify (Step 6 only): `docs/superpowers/specs/2026-08-21-custom-model-endpoints-design.md`

**Interfaces:**
- Consumes: `startAnthropicGateway` from Task 1.
- Produces: a recorded answer that Task 3 branches on.

- [ ] **Step 1: Start a throwaway stub gateway**

Write `/tmp/wire-id-spike.ts` and run it with `bun /tmp/wire-id-spike.ts`. Keep it running; it prints its base URL.

```ts
import { startAnthropicGateway } from "/Users/dylan/projects/openwork/evals/packages/testkit/src/anthropic-gateway.ts";

const gateway = await startAnthropicGateway({
  modelId: "wire-id",
  modelName: "Spike Model",
  reply: "spike reached",
  expectHeader: { name: "x-api-key", value: "spike-key" },
});
console.log("BASE_URL", gateway.baseUrl);
setInterval(() => {
  for (const request of gateway.requests()) {
    if (request.path.endsWith("/messages")) console.log("MODEL_ON_WIRE", request.model);
  }
}, 2000);
```

- [ ] **Step 2: Launch the headless stack**

Run from the repo root: `pnpm dev:headless-web --detach`

Then read `tmp/dev-headless-web.json`. It carries `openworkUrl`, `token`
(client bearer), `hostToken`, and the workspace. The file is owner-only because
it holds live tokens — do not print it into a report or a commit.

- [ ] **Step 3: Install a hand-written provider entry with a mismatched id**

The display id and the upstream id differ on purpose: the map key is
`display-id`, the entry's `id` field is `wire-id`. Whichever string the gateway
receives is the answer.

```bash
curl -sS -X PATCH "$OPENWORK_URL/runtime-config/providers" \
  -H "x-openwork-host-token: $HOST_TOKEN" \
  -H "content-type: application/json" \
  -d '{"provider":{"cep_spike":{"npm":"@ai-sdk/anthropic","name":"Spike","options":{"baseURL":"'"$BASE_URL"'","apiKey":"spike-key"},"models":{"display-id":{"id":"wire-id","name":"Spike Model"}}}}}'
```

Expect `{"ok":true,...}` with a `reload` field. If `reload` is `"skipped"`, the
write did not change anything — check the payload.

- [ ] **Step 4: Send one message through the `display-id` model over HTTP**

No UI is needed. The OpenWork server proxies the engine under `/opencode/*`
(see `apps/server/src/opencode-proxy-gate.ts`), so drive the engine directly
with the client bearer token.

Determine the exact request shape from the installed SDK rather than guessing —
read `node_modules/@opencode-ai/sdk` types for the session-create and
session-message operations, or `apps/app/src/app/lib/` for an existing call
site. You need to (a) create a session in the workspace and (b) post a text
message selecting `providerID: "cep_spike"`, `modelID: "display-id"`.

The message will fail to produce a useful answer — the stub returns a canned
reply and the engine may error afterwards. That does not matter. The only thing
being measured is what the gateway received.

- [ ] **Step 5: Read the answer**

Watch the spike script's output.
- `MODEL_ON_WIRE wire-id` → the engine honors `id`. **`wireId` stays** in Task 3 exactly as the spec describes.
- `MODEL_ON_WIRE display-id` → the engine ignores `id`. **`wireId` is dropped**: remove it from `CustomEndpointModelDraft`, remove the "Upstream id" column from the form in Task 8, and instead render a warning under the model table whenever a model id does not match `/^claude-[a-z]+-\d/` for the Anthropic dialect, reading: *"This id is not a canonical Claude name, so extended thinking may not be enabled for it."*

If no `/messages` request reaches the stub at all, the answer is neither —
report BLOCKED with the engine's error rather than guessing.

- [ ] **Step 6: Record the answer in the spec and commit**

Replace the "## Open risk" section of `docs/superpowers/specs/2026-08-21-custom-model-endpoints-design.md` with a "## Resolved: model wire ids" section stating which id reached the gateway, the date, and which branch the plan took.

```bash
git add docs/superpowers/specs/2026-08-21-custom-model-endpoints-design.md
git commit -m "docs(providers): record whether the engine honors a model entry id"
```

- [ ] **Step 7: Tear down**

```bash
curl -sS -X PATCH "$OPENWORK_SERVER_URL/runtime-config/providers" \
  -H "x-openwork-host-token: $HOST_TOKEN" -H "content-type: application/json" \
  -d '{"provider":{"cep_spike":null}}'
rm /tmp/wire-id-spike.ts
```

Kill the spike script and the headless stack. Confirm `git status` is clean apart from the spec commit.

---

### Task 3: The config builder

The pure heart of the feature: draft → `ProviderConfig` and back. Every later task depends on these names and types.

If Task 2 answered "the engine ignores `id`", omit `wireId` from `CustomEndpointModelDraft` and drop the `id` line in `buildCustomEndpointConfig`/`parseCustomEndpointConfig` plus the two `wireId` assertions below. Everything else is unchanged.

**Files:**
- Create: `apps/app/src/react-app/domains/connections/provider-auth/custom-endpoint-config.ts`
- Test: `apps/app/tests/custom-endpoint-config.test.ts`

**Interfaces:**
- Consumes: `ProviderConfig` from `@opencode-ai/sdk/v2/client` (same import `openai-image-extension.ts:1` uses).
- Produces:
  ```ts
  export type CustomEndpointDialect = "anthropic" | "openai";
  export type CustomEndpointAuthScheme = "x-api-key" | "bearer" | "custom-header";
  export type CustomEndpointModelDraft = {
    id: string;
    wireId: string | null;
    name: string;
    catalog: Record<string, unknown> | null;
  };
  export type CustomEndpointDraft = {
    providerId: string;
    name: string;
    dialect: CustomEndpointDialect;
    baseUrl: string;
    authScheme: CustomEndpointAuthScheme;
    authHeaderName: string | null;
    credentialEnvKey: string;
    headers: Record<string, string>;
    models: CustomEndpointModelDraft[];
  };
  export const CUSTOM_ENDPOINT_PREFIX = "cep_";
  export function isCustomEndpointProviderKey(id: string): boolean;
  export function envReference(key: string): string;
  export function customEndpointAuthSchemes(dialect: CustomEndpointDialect): CustomEndpointAuthScheme[];
  export function deriveCustomEndpointIds(name: string, taken: Iterable<string>): { providerId: string; credentialEnvKey: string };
  export function buildCustomEndpointConfig(draft: CustomEndpointDraft): ProviderConfig;
  export function parseCustomEndpointConfig(providerId: string, entry: Record<string, unknown>): CustomEndpointDraft | null;
  export function validateCustomEndpointDraft(draft: CustomEndpointDraft): string | null;
  ```

- [ ] **Step 1: Write the failing test**

Create `apps/app/tests/custom-endpoint-config.test.ts`:

```ts
import { describe, expect, test } from "bun:test";

import {
  buildCustomEndpointConfig,
  customEndpointAuthSchemes,
  deriveCustomEndpointIds,
  envReference,
  isCustomEndpointProviderKey,
  parseCustomEndpointConfig,
  validateCustomEndpointDraft,
  type CustomEndpointDraft,
} from "../src/react-app/domains/connections/provider-auth/custom-endpoint-config";

function draft(overrides: Partial<CustomEndpointDraft> = {}): CustomEndpointDraft {
  return {
    providerId: "cep_corp_claude",
    name: "Corp Claude",
    dialect: "anthropic",
    baseUrl: "https://gw.corp.example/anthropic/v1",
    authScheme: "bearer",
    authHeaderName: null,
    credentialEnvKey: "CEP_CORP_CLAUDE_API_KEY",
    headers: { "X-Corp-Tenant": "applab" },
    models: [{ id: "claude-sonnet-4-5", wireId: null, name: "Claude Sonnet 4.5", catalog: null }],
    ...overrides,
  };
}

describe("key ownership", () => {
  test("recognizes its own prefix and nothing else", () => {
    expect(isCustomEndpointProviderKey("cep_corp_claude")).toBe(true);
    expect(isCustomEndpointProviderKey("CEP_Corp")).toBe(true);
    expect(isCustomEndpointProviderKey("lpr_anthropic_team")).toBe(false);
    expect(isCustomEndpointProviderKey("openwork")).toBe(false);
    expect(isCustomEndpointProviderKey("anthropic")).toBe(false);
  });
});

describe("id derivation", () => {
  test("slugs the display name and derives a matching env key", () => {
    expect(deriveCustomEndpointIds("Corp Claude", [])).toEqual({
      providerId: "cep_corp_claude",
      credentialEnvKey: "CEP_CORP_CLAUDE_API_KEY",
    });
  });

  test("collapses punctuation and trims edges", () => {
    expect(deriveCustomEndpointIds("  ACME — Claude (EU)!  ", []).providerId).toBe("cep_acme_claude_eu");
  });

  test("suffixes on collision without touching the taken entry", () => {
    const result = deriveCustomEndpointIds("Corp Claude", ["cep_corp_claude", "cep_corp_claude_2"]);
    expect(result.providerId).toBe("cep_corp_claude_3");
    expect(result.credentialEnvKey).toBe("CEP_CORP_CLAUDE_3_API_KEY");
  });

  test("falls back to a stable slug when the name has no usable characters", () => {
    expect(deriveCustomEndpointIds("!!!", []).providerId).toBe("cep_endpoint");
  });
});

describe("auth schemes by dialect", () => {
  test("x-api-key is offered for anthropic only", () => {
    expect(customEndpointAuthSchemes("anthropic")).toEqual(["x-api-key", "bearer", "custom-header"]);
    expect(customEndpointAuthSchemes("openai")).toEqual(["bearer", "custom-header"]);
  });
});

describe("buildCustomEndpointConfig", () => {
  test("anthropic + bearer puts the env reference on authToken", () => {
    const config = buildCustomEndpointConfig(draft());
    expect(config.npm).toBe("@ai-sdk/anthropic");
    expect(config.name).toBe("Corp Claude");
    expect(config.options).toEqual({
      baseURL: "https://gw.corp.example/anthropic/v1",
      authToken: "{env:CEP_CORP_CLAUDE_API_KEY}",
      headers: { "X-Corp-Tenant": "applab" },
    });
  });

  test("anthropic + x-api-key puts the env reference on apiKey", () => {
    const config = buildCustomEndpointConfig(draft({ authScheme: "x-api-key" }));
    expect(config.options).toEqual({
      baseURL: "https://gw.corp.example/anthropic/v1",
      apiKey: "{env:CEP_CORP_CLAUDE_API_KEY}",
      headers: { "X-Corp-Tenant": "applab" },
    });
  });

  test("custom-header carries the credential and sets neither apiKey nor authToken", () => {
    const config = buildCustomEndpointConfig(
      draft({ authScheme: "custom-header", authHeaderName: "X-Corp-Token" }),
    );
    expect(config.options).toEqual({
      baseURL: "https://gw.corp.example/anthropic/v1",
      headers: { "X-Corp-Tenant": "applab", "X-Corp-Token": "{env:CEP_CORP_CLAUDE_API_KEY}" },
    });
  });

  test("openai + bearer uses apiKey because Bearer is native there", () => {
    const config = buildCustomEndpointConfig(draft({ dialect: "openai", authScheme: "bearer" }));
    expect(config.npm).toBe("@ai-sdk/openai-compatible");
    expect(config.options).toEqual({
      baseURL: "https://gw.corp.example/anthropic/v1",
      apiKey: "{env:CEP_CORP_CLAUDE_API_KEY}",
      headers: { "X-Corp-Tenant": "applab" },
    });
  });

  test("the auth header wins over a static header of the same name", () => {
    const config = buildCustomEndpointConfig(
      draft({
        authScheme: "custom-header",
        authHeaderName: "X-Corp-Token",
        headers: { "X-Corp-Token": "stale-literal" },
      }),
    );
    expect(config.options).toMatchObject({
      headers: { "X-Corp-Token": "{env:CEP_CORP_CLAUDE_API_KEY}" },
    });
  });

  test("never declares env, which would trigger the managed auth bridge", () => {
    expect(buildCustomEndpointConfig(draft()).env).toBeUndefined();
  });

  test("model entries are keyed by display id and carry catalog metadata", () => {
    const config = buildCustomEndpointConfig(
      draft({
        models: [{
          id: "claude-sonnet-4-5",
          wireId: "corp-sonnet",
          name: "Corp Sonnet",
          catalog: { reasoning: true, limit: { context: 200000, output: 64000 } },
        }],
      }),
    );
    expect(config.models).toEqual({
      "claude-sonnet-4-5": {
        id: "corp-sonnet",
        name: "Corp Sonnet",
        reasoning: true,
        limit: { context: 200000, output: 64000 },
      },
    });
  });

  test("omits the headers key entirely when there are no headers", () => {
    const config = buildCustomEndpointConfig(draft({ headers: {} }));
    expect(config.options).toEqual({
      baseURL: "https://gw.corp.example/anthropic/v1",
      authToken: "{env:CEP_CORP_CLAUDE_API_KEY}",
    });
  });
});

describe("round trip", () => {
  const cases: Array<[string, CustomEndpointDraft]> = [
    ["anthropic + x-api-key", draft({ authScheme: "x-api-key" })],
    ["anthropic + bearer", draft({ authScheme: "bearer" })],
    ["anthropic + custom-header", draft({ authScheme: "custom-header", authHeaderName: "X-Corp-Token" })],
    ["openai + bearer", draft({ dialect: "openai", authScheme: "bearer" })],
    ["openai + custom-header", draft({ dialect: "openai", authScheme: "custom-header", authHeaderName: "X-Corp-Token" })],
  ];

  for (const [label, value] of cases) {
    test(`parse(build(draft)) === draft for ${label}`, () => {
      const config = buildCustomEndpointConfig(value);
      const record: Record<string, unknown> = { ...config };
      expect(parseCustomEndpointConfig(value.providerId, record)).toEqual(value);
    });
  }

  test("returns null for a provider entry this feature does not own", () => {
    const config = buildCustomEndpointConfig(draft());
    expect(parseCustomEndpointConfig("lpr_anthropic_team", { ...config })).toBeNull();
  });

  test("returns null for an entry with no recognizable base URL", () => {
    expect(parseCustomEndpointConfig("cep_broken", { npm: "@ai-sdk/anthropic" })).toBeNull();
  });
});

describe("validateCustomEndpointDraft", () => {
  test("accepts a well-formed draft", () => {
    expect(validateCustomEndpointDraft(draft())).toBeNull();
  });

  test("requires a display name", () => {
    expect(validateCustomEndpointDraft(draft({ name: "  " }))).toBe("A name is required.");
  });

  test("requires an http(s) base URL", () => {
    expect(validateCustomEndpointDraft(draft({ baseUrl: "" }))).toBe("A base URL is required.");
    expect(validateCustomEndpointDraft(draft({ baseUrl: "gw.corp.example" })))
      .toBe("The base URL must start with http:// or https://.");
  });

  test("requires a header name for the custom-header scheme", () => {
    expect(validateCustomEndpointDraft(draft({ authScheme: "custom-header", authHeaderName: " " })))
      .toBe("A header name is required for the custom header auth method.");
  });

  test("rejects an auth scheme the dialect does not offer", () => {
    expect(validateCustomEndpointDraft(draft({ dialect: "openai", authScheme: "x-api-key" })))
      .toBe("This auth method is not available for OpenAI-compatible endpoints.");
  });

  test("rejects a reserved or malformed env key", () => {
    expect(validateCustomEndpointDraft(draft({ credentialEnvKey: "OPENWORK_TOKEN" })))
      .toBe("The environment variable name cannot start with OPENWORK_ or OPENCODE_.");
    expect(validateCustomEndpointDraft(draft({ credentialEnvKey: "2BAD" })))
      .toBe("The environment variable name must start with a letter or underscore and contain only letters, digits, and underscores.");
  });

  test("requires at least one model, because a model-less custom provider is filtered from the picker", () => {
    expect(validateCustomEndpointDraft(draft({ models: [] })))
      .toBe("Add at least one model.");
  });

  test("rejects duplicate model ids", () => {
    const models = [
      { id: "claude-sonnet-4-5", wireId: null, name: "A", catalog: null },
      { id: "claude-sonnet-4-5", wireId: null, name: "B", catalog: null },
    ];
    expect(validateCustomEndpointDraft(draft({ models }))).toBe("Model ids must be unique.");
  });
});

describe("envReference", () => {
  test("wraps a key in OpenCode substitution syntax", () => {
    expect(envReference("CEP_CORP_CLAUDE_API_KEY")).toBe("{env:CEP_CORP_CLAUDE_API_KEY}");
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd apps/app && bun test --isolate tests/custom-endpoint-config.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the module**

Create `apps/app/src/react-app/domains/connections/provider-auth/custom-endpoint-config.ts`:

```ts
import type { ProviderConfig } from "@opencode-ai/sdk/v2/client";

/**
 * A custom model endpoint is an OpenCode provider entry that OpenWork owns,
 * marked by the `cep_` key prefix — the same ownership-by-prefix convention
 * the cloud-import system uses for `lpr_`. The provider map is the only store,
 * so this module must be able to rebuild a draft from an entry losslessly.
 */

export type CustomEndpointDialect = "anthropic" | "openai";
export type CustomEndpointAuthScheme = "x-api-key" | "bearer" | "custom-header";

export type CustomEndpointModelDraft = {
  /** Key in the provider's `models` map; the id shown in the picker. */
  id: string;
  /** Id sent upstream when the gateway renames models. Null means "same as id". */
  wireId: string | null;
  name: string;
  /** models.dev metadata supplied by the server probe, spread into the entry. */
  catalog: Record<string, unknown> | null;
};

export type CustomEndpointDraft = {
  providerId: string;
  name: string;
  dialect: CustomEndpointDialect;
  baseUrl: string;
  authScheme: CustomEndpointAuthScheme;
  authHeaderName: string | null;
  credentialEnvKey: string;
  headers: Record<string, string>;
  models: CustomEndpointModelDraft[];
};

export const CUSTOM_ENDPOINT_PREFIX = "cep_";

const ANTHROPIC_NPM = "@ai-sdk/anthropic";
const OPENAI_NPM = "@ai-sdk/openai-compatible";
const ENV_REFERENCE_PATTERN = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_ENV_PREFIXES = ["OPENWORK_", "OPENCODE_"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") result[key] = entry;
  }
  return result;
}

const CUSTOM_ENDPOINT_KEY_PATTERN = /^cep_/i;

export function isCustomEndpointProviderKey(id: string): boolean {
  return CUSTOM_ENDPOINT_KEY_PATTERN.test(id.trim());
}

export function envReference(key: string): string {
  return `{env:${key}}`;
}

export function customEndpointAuthSchemes(dialect: CustomEndpointDialect): CustomEndpointAuthScheme[] {
  // `x-api-key` carries no meaning for the OpenAI family — @ai-sdk/openai-compatible
  // sends `apiKey` as a Bearer token — so it is not offered there.
  return dialect === "anthropic"
    ? ["x-api-key", "bearer", "custom-header"]
    : ["bearer", "custom-header"];
}

function slug(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || "endpoint";
}

export function deriveCustomEndpointIds(
  name: string,
  taken: Iterable<string>,
): { providerId: string; credentialEnvKey: string } {
  const used = new Set([...taken].map((entry) => entry.trim().toLowerCase()));
  const base = slug(name);
  let candidate = `${CUSTOM_ENDPOINT_PREFIX}${base}`;
  let suffix = 1;
  while (used.has(candidate.toLowerCase())) {
    suffix += 1;
    candidate = `${CUSTOM_ENDPOINT_PREFIX}${base}_${suffix}`;
  }
  return {
    providerId: candidate,
    credentialEnvKey: `${candidate.toUpperCase()}_API_KEY`,
  };
}

function authOptions(draft: CustomEndpointDraft): {
  apiKey?: string;
  authToken?: string;
  authHeader: Record<string, string>;
} {
  const reference = envReference(draft.credentialEnvKey);
  if (draft.authScheme === "custom-header") {
    const headerName = draft.authHeaderName?.trim() ?? "";
    return { authHeader: headerName ? { [headerName]: reference } : {} };
  }
  if (draft.authScheme === "bearer") {
    // @ai-sdk/anthropic exposes authToken for `Authorization: Bearer`;
    // @ai-sdk/openai-compatible already sends apiKey as a Bearer token.
    return draft.dialect === "anthropic"
      ? { authToken: reference, authHeader: {} }
      : { apiKey: reference, authHeader: {} };
  }
  return { apiKey: reference, authHeader: {} };
}

export function buildCustomEndpointConfig(draft: CustomEndpointDraft): ProviderConfig {
  const auth = authOptions(draft);
  // The auth header goes on last so a stale static header of the same name
  // cannot shadow the credential.
  const headers = { ...draft.headers, ...auth.authHeader };

  const options: Record<string, unknown> = { baseURL: draft.baseUrl.trim() };
  if (auth.apiKey !== undefined) options.apiKey = auth.apiKey;
  if (auth.authToken !== undefined) options.authToken = auth.authToken;
  if (Object.keys(headers).length > 0) options.headers = headers;

  const models: Record<string, Record<string, unknown>> = {};
  for (const model of draft.models) {
    const entry: Record<string, unknown> = { ...(model.catalog ?? {}) };
    if (model.wireId?.trim()) entry.id = model.wireId.trim();
    else delete entry.id;
    entry.name = model.name.trim() || model.id;
    models[model.id] = entry;
  }

  return {
    npm: draft.dialect === "anthropic" ? ANTHROPIC_NPM : OPENAI_NPM,
    name: draft.name.trim(),
    options,
    models,
  };
}

function readEnvKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = ENV_REFERENCE_PATTERN.exec(value);
  return match ? match[1] : null;
}

export function parseCustomEndpointConfig(
  providerId: string,
  entry: Record<string, unknown>,
): CustomEndpointDraft | null {
  if (!isCustomEndpointProviderKey(providerId)) return null;
  const options = isRecord(entry.options) ? entry.options : null;
  const baseUrl = options && typeof options.baseURL === "string" ? options.baseURL : "";
  if (!baseUrl) return null;

  const dialect: CustomEndpointDialect = entry.npm === OPENAI_NPM ? "openai" : "anthropic";
  const headers = stringRecord(options?.headers);

  let authScheme: CustomEndpointAuthScheme = "x-api-key";
  let authHeaderName: string | null = null;
  let credentialEnvKey = readEnvKey(options?.apiKey) ?? "";

  const authTokenKey = readEnvKey(options?.authToken);
  if (authTokenKey) {
    authScheme = "bearer";
    credentialEnvKey = authTokenKey;
  } else if (credentialEnvKey) {
    authScheme = dialect === "openai" ? "bearer" : "x-api-key";
  } else {
    for (const [name, value] of Object.entries(headers)) {
      const key = readEnvKey(value);
      if (!key) continue;
      authScheme = "custom-header";
      authHeaderName = name;
      credentialEnvKey = key;
      delete headers[name];
      break;
    }
  }
  if (!credentialEnvKey) return null;

  const models: CustomEndpointModelDraft[] = [];
  const rawModels = isRecord(entry.models) ? entry.models : {};
  for (const [id, value] of Object.entries(rawModels)) {
    if (!isRecord(value)) continue;
    const catalog: Record<string, unknown> = { ...value };
    const wireId = typeof catalog.id === "string" ? catalog.id : null;
    const name = typeof catalog.name === "string" ? catalog.name : id;
    delete catalog.id;
    delete catalog.name;
    models.push({
      id,
      wireId,
      name,
      catalog: Object.keys(catalog).length > 0 ? catalog : null,
    });
  }

  return {
    providerId,
    name: typeof entry.name === "string" ? entry.name : providerId,
    dialect,
    baseUrl,
    authScheme,
    authHeaderName,
    credentialEnvKey,
    headers,
    models,
  };
}

export function validateCustomEndpointDraft(draft: CustomEndpointDraft): string | null {
  if (!draft.name.trim()) return "A name is required.";

  const baseUrl = draft.baseUrl.trim();
  if (!baseUrl) return "A base URL is required.";
  if (!/^https?:\/\//i.test(baseUrl)) return "The base URL must start with http:// or https://.";

  if (!customEndpointAuthSchemes(draft.dialect).includes(draft.authScheme)) {
    return "This auth method is not available for OpenAI-compatible endpoints.";
  }
  if (draft.authScheme === "custom-header" && !draft.authHeaderName?.trim()) {
    return "A header name is required for the custom header auth method.";
  }

  const envKey = draft.credentialEnvKey.trim();
  if (RESERVED_ENV_PREFIXES.some((prefix) => envKey.toUpperCase().startsWith(prefix))) {
    return "The environment variable name cannot start with OPENWORK_ or OPENCODE_.";
  }
  if (!ENV_KEY_PATTERN.test(envKey)) {
    return "The environment variable name must start with a letter or underscore and contain only letters, digits, and underscores.";
  }

  // A provider with `source: "custom"` and no models is filtered out of the
  // picker by provider-list-query.ts, so it would save and then vanish.
  if (draft.models.length === 0) return "Add at least one model.";
  const ids = draft.models.map((model) => model.id.trim());
  if (ids.some((id) => !id)) return "Every model needs an id.";
  if (new Set(ids).size !== ids.length) return "Model ids must be unique.";

  return null;
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd apps/app && bun test --isolate tests/custom-endpoint-config.test.ts`
Expected: PASS, all tests.

- [ ] **Step 5: Typecheck**

Run: `cd apps/app && pnpm typecheck`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add apps/app/src/react-app/domains/connections/provider-auth/custom-endpoint-config.ts apps/app/tests/custom-endpoint-config.test.ts
git commit -m "feat(providers): add the custom endpoint config builder"
```

---

### Task 4: The server-side probe

Reachability testing plus models.dev catalog enrichment. Runs on the server because a corporate gateway will not send CORS headers.

**Files:**
- Create: `apps/server/src/custom-endpoint-probe.ts`
- Test: `apps/server/src/custom-endpoint-probe.test.ts`

**Interfaces:**
- Consumes: `externalFetch` from `./server-fetch.js`; `resolveOpencodeModelsUrl` from `./opencode-models-url.js`.
- Produces:
  ```ts
  export type CustomEndpointProbeInput = {
    dialect: "anthropic" | "openai";
    baseUrl: string;
    authScheme: "x-api-key" | "bearer" | "custom-header";
    authHeaderName?: string | null;
    credential?: string | null;
    headers?: Record<string, string> | null;
  };
  export type CustomEndpointProbeModel = {
    id: string;
    name: string | null;
    catalog: Record<string, unknown> | null;
  };
  export type CustomEndpointProbeResult = {
    ok: boolean;
    detail: string;
    models: CustomEndpointProbeModel[];
  };
  export function customEndpointProbeHeaders(input: CustomEndpointProbeInput): Record<string, string>;
  export async function probeCustomEndpoint(
    input: CustomEndpointProbeInput,
    deps?: {
      fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
      catalog?: () => Promise<Record<string, Record<string, unknown>>>;
    },
  ): Promise<CustomEndpointProbeResult>;
  ```

- [ ] **Step 1: Write the failing test**

Create `apps/server/src/custom-endpoint-probe.test.ts`:

```ts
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

  // Mock PER-URL, not uniformly. If /messages also returned 401 these tests
  // would pass with the auth short-circuit deleted — the fallback would produce
  // the same ok:false result — and the property they name would be unguarded.
  // Returning 400 from /messages is what the short-circuit must prevent being
  // reported as success.
  test("reports an auth failure without falling through to the messages fallback", async () => {
    const calls: string[] = [];
    const result = await probeCustomEndpoint(input(), {
      fetchImpl: async (url) => {
        calls.push(url);
        if (url.endsWith("/models")) return jsonResponse(401, { error: "unauthorized" });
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
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd apps/server && bun --conditions=development test src/custom-endpoint-probe.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the probe**

Create `apps/server/src/custom-endpoint-probe.ts`. Note the bare-fetch ban: the injected dependency is named `fetchImpl` and defaults to `externalFetch`, never to a bare `fetch` reference.

```ts
import { externalFetch } from "./server-fetch.js";
import { resolveOpencodeModelsUrl } from "./opencode-models-url.js";

/**
 * Reachability + model discovery for a user-configured model endpoint.
 *
 * Gateways vary: some proxy the whole API including `GET {base}/models`, many
 * only proxy the completions route. For the Anthropic dialect we therefore fall
 * back to `POST {base}/messages` with an intentionally empty body — Anthropic
 * rejects it with 400 *before* running inference, so reachability and auth are
 * proven without spending tokens.
 */

export type CustomEndpointProbeInput = {
  dialect: "anthropic" | "openai";
  baseUrl: string;
  authScheme: "x-api-key" | "bearer" | "custom-header";
  authHeaderName?: string | null;
  credential?: string | null;
  headers?: Record<string, string> | null;
};

export type CustomEndpointProbeModel = {
  id: string;
  name: string | null;
  catalog: Record<string, unknown> | null;
};

export type CustomEndpointProbeResult = {
  ok: boolean;
  detail: string;
  models: CustomEndpointProbeModel[];
};

type ProbeFetch = (url: string, init?: RequestInit) => Promise<Response>;

type ProbeDeps = {
  fetchImpl?: ProbeFetch;
  catalog?: () => Promise<Record<string, Record<string, unknown>>>;
};

const ANTHROPIC_VERSION = "2023-06-01";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimBase(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

export function customEndpointProbeHeaders(input: CustomEndpointProbeInput): Record<string, string> {
  const headers: Record<string, string> = { ...(input.headers ?? {}) };
  if (input.dialect === "anthropic") headers["anthropic-version"] = ANTHROPIC_VERSION;

  const credential = input.credential?.trim();
  if (!credential) return headers;

  if (input.authScheme === "custom-header") {
    const name = input.authHeaderName?.trim();
    if (name) headers[name] = credential;
    return headers;
  }
  if (input.authScheme === "bearer") {
    headers.Authorization = `Bearer ${credential}`;
    return headers;
  }
  headers["x-api-key"] = credential;
  return headers;
}

/**
 * Flatten the models.dev catalog for one dialect's canonical provider, so a
 * gateway that serves `claude-sonnet-4-5` inherits the real limits and costs.
 */
async function defaultCatalog(dialect: "anthropic" | "openai"): Promise<Record<string, Record<string, unknown>>> {
  try {
    const modelsUrl = await resolveOpencodeModelsUrl();
    const response = await externalFetch(`${modelsUrl.replace(/\/+$/, "")}/api.json`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return {};
    const payload: unknown = await response.json();
    if (!isRecord(payload)) return {};
    const provider = payload[dialect === "anthropic" ? "anthropic" : "openai"];
    if (!isRecord(provider) || !isRecord(provider.models)) return {};
    const result: Record<string, Record<string, unknown>> = {};
    for (const [id, entry] of Object.entries(provider.models)) {
      if (isRecord(entry)) result[id] = entry;
    }
    return result;
  } catch {
    // The catalog is an enrichment, never a gate. A gateway with unknown model
    // ids must still be usable.
    return {};
  }
}

function readModelList(payload: unknown): Array<{ id: string; name: string | null }> {
  if (!isRecord(payload) || !Array.isArray(payload.data)) return [];
  const models: Array<{ id: string; name: string | null }> = [];
  for (const entry of payload.data) {
    if (!isRecord(entry) || typeof entry.id !== "string" || !entry.id.trim()) continue;
    const display = entry.display_name ?? entry.name;
    models.push({ id: entry.id, name: typeof display === "string" ? display : null });
  }
  return models;
}

function enrich(
  models: Array<{ id: string; name: string | null }>,
  catalog: Record<string, Record<string, unknown>>,
): CustomEndpointProbeModel[] {
  return models.map((model) => {
    const known = catalog[model.id];
    const entry: Record<string, unknown> | null = known ? { ...known } : null;
    if (entry) {
      delete entry.id;
      delete entry.name;
    }
    return {
      id: model.id,
      name: model.name ?? (known && typeof known.name === "string" ? known.name : null),
      catalog: entry && Object.keys(entry).length > 0 ? entry : null,
    };
  });
}

function statusDetail(status: number, dialect: "anthropic" | "openai", statusText: string): string {
  if (status === 401 || status === 403) {
    return `Authentication failed (HTTP ${status}). Check the credential.`;
  }
  if (status === 404) {
    const route = dialect === "anthropic" ? "{base}/messages" : "{base}/chat/completions";
    const label = dialect === "anthropic" ? "messages" : "completions";
    return `Not found (HTTP 404). Check the base URL — ${route} must be the ${label} endpoint, so a /v1 segment may be missing or extra.`;
  }
  return statusText.trim()
    ? `HTTP ${status} ${statusText.trim()} from the gateway.`
    : `HTTP ${status} from the gateway.`;
}

export async function probeCustomEndpoint(
  input: CustomEndpointProbeInput,
  deps: ProbeDeps = {},
): Promise<CustomEndpointProbeResult> {
  const request: ProbeFetch = deps.fetchImpl ?? ((url, init) => externalFetch(url, init));
  const loadCatalog = deps.catalog ?? (() => defaultCatalog(input.dialect));
  const base = trimBase(input.baseUrl);
  const headers = customEndpointProbeHeaders(input);

  let listStatus: number | null = null;
  let listStatusText = "";
  try {
    const response = await request(`${base}/models`, {
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) {
      const models = readModelList(await response.json());
      const enriched = enrich(models, await loadCatalog());
      return {
        ok: true,
        detail: `Found ${enriched.length} model${enriched.length === 1 ? "" : "s"}.`,
        models: enriched,
      };
    }
    listStatus = response.status;
    listStatusText = response.statusText;
  } catch (error) {
    if (input.dialect !== "anthropic") {
      return { ok: false, detail: error instanceof Error ? error.message : String(error), models: [] };
    }
  }

  if (input.dialect !== "anthropic") {
    return {
      ok: false,
      detail: statusDetail(listStatus ?? 0, input.dialect, listStatusText),
      models: [],
    };
  }

  // Auth failures are conclusive — do not let the fallback report success.
  if (listStatus === 401 || listStatus === 403) {
    return { ok: false, detail: statusDetail(listStatus, input.dialect, listStatusText), models: [] };
  }

  try {
    const response = await request(`${base}/messages`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok || response.status === 400) {
      return {
        ok: true,
        detail: "Reachable. This gateway has no model list — add model ids by hand.",
        models: [],
      };
    }
    return { ok: false, detail: statusDetail(response.status, input.dialect, response.statusText), models: [] };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error), models: [] };
  }
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd apps/server && bun --conditions=development test src/custom-endpoint-probe.test.ts`
Expected: PASS, all tests.

- [ ] **Step 5: Verify the bare-fetch rule still holds**

Run: `cd apps/server && bun --conditions=development test src/no-bare-fetch.test.ts`
Expected: PASS. If it fails, you wrote `?? fetch` or `= fetch` somewhere — use `externalFetch` explicitly.

- [ ] **Step 6: Commit**

```bash
git add apps/server/src/custom-endpoint-probe.ts apps/server/src/custom-endpoint-probe.test.ts
git commit -m "feat(server): probe custom model endpoints for reachability and models"
```

---

### Task 5: The probe route

Expose Task 4 over HTTP so the renderer can test a gateway it cannot reach directly.

**Files:**
- Modify: `apps/server/src/server.ts` (add a route next to the existing `PATCH /runtime-config/providers` at line ~2597)
- Test: `apps/server/src/custom-endpoint-probe-route.test.ts`

**Interfaces:**
- Consumes: `probeCustomEndpoint`, `CustomEndpointProbeInput` from Task 4; `addRoute`, `readJsonBody`, `jsonResponse`, `ApiError`, `ensureWritable` from `server.ts`'s existing helpers.
- Produces: `POST /provider-endpoint/probe` (host-token scope), body `CustomEndpointProbeInput`, response `CustomEndpointProbeResult`.

- [ ] **Step 1: Write the failing test**

Model the harness on `apps/server/src/runtime-config-global-providers.test.ts:17-60` — same temp root, token constants, and `startServer` usage.

**Read that file before writing this one.** Three things below are already verified against it: `startServer(config)` resolves to an object with `port` and `stop()` (there is **no** `.url`), the config helper uses `satisfies ServerConfig` with the full field set copied below, and that test already proves a client bearer token on a host-token route gets **401** — which is what this task's first test asserts.

Create `apps/server/src/custom-endpoint-probe-route.test.ts`:

```ts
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
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd apps/server && bun --conditions=development test src/custom-endpoint-probe-route.test.ts`
Expected: FAIL — the route 404s.

- [ ] **Step 3: Add the payload parser**

In `apps/server/src/server.ts`, next to `parseRuntimeProviderPatchPayload` (line ~388):

```ts
function parseCustomEndpointProbePayload(body: Record<string, unknown>): CustomEndpointProbeInput {
  const dialect = body.dialect;
  if (dialect !== "anthropic" && dialect !== "openai") {
    throw new ApiError(400, "invalid_payload", "dialect must be \"anthropic\" or \"openai\"");
  }
  const baseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
  if (!baseUrl) throw new ApiError(400, "invalid_payload", "baseUrl is required");

  const authScheme = body.authScheme;
  if (authScheme !== "x-api-key" && authScheme !== "bearer" && authScheme !== "custom-header") {
    throw new ApiError(400, "invalid_payload", "authScheme must be \"x-api-key\", \"bearer\", or \"custom-header\"");
  }
  if (authScheme === "custom-header" && (typeof body.authHeaderName !== "string" || !body.authHeaderName.trim())) {
    throw new ApiError(400, "invalid_payload", "authHeaderName is required for the custom-header scheme");
  }

  const headers: Record<string, string> = {};
  if (isRecord(body.headers)) {
    for (const [name, value] of Object.entries(body.headers)) {
      if (typeof value === "string") headers[name] = value;
    }
  }

  return {
    dialect,
    baseUrl,
    authScheme,
    authHeaderName: typeof body.authHeaderName === "string" ? body.authHeaderName : null,
    credential: typeof body.credential === "string" ? body.credential : null,
    headers,
  };
}
```

Add the import at the top of `server.ts`, alongside the other local imports:

```ts
import { probeCustomEndpoint, type CustomEndpointProbeInput } from "./custom-endpoint-probe.js";
```

- [ ] **Step 4: Register the route**

Immediately after the `PATCH /runtime-config/providers` route block (which ends around line 2632):

```ts
  addRoute(routes, "POST", "/provider-endpoint/probe", "host-token", async (ctx) => {
    // Host scope: the request carries a live credential, so it must never be
    // reachable with a workspace client token.
    const body = await readJsonBody(ctx.request);
    const probe = parseCustomEndpointProbePayload(body);
    return jsonResponse(await probeCustomEndpoint(probe));
  });
```

Note there is deliberately no `ensureWritable(config)` — probing changes nothing, so it must work on a read-only server.

- [ ] **Step 5: Run the test to verify it passes**

Run: `cd apps/server && bun --conditions=development test src/custom-endpoint-probe-route.test.ts`
Expected: PASS, 4 tests.

- [ ] **Step 6: Run the full server suite and typecheck**

Run: `cd apps/server && bun --conditions=development test && pnpm typecheck`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add apps/server/src/server.ts apps/server/src/custom-endpoint-probe-route.test.ts
git commit -m "feat(server): add the custom endpoint probe route"
```

---

### Task 6: Deliver the env store to the engine

`{env:VAR}` only resolves if the engine process actually has the variable. On desktop it does, because the shell injects the store into every child and the engine inherits it. The headless lane does not: `engineEnv` in `cli.ts:78` is a fixed handful of variables. Without this, Bearer and custom-header endpoints fail under `pnpm dev:headless-web`.

**Files:**
- Create: `apps/server/src/engine-env.ts`
- Modify: `apps/server/src/cli.ts:78-101`, `apps/server/src/embedded.ts:205-235`
- Test: `apps/server/src/engine-env.test.ts`

**Interfaces:**
- Consumes: `isReservedEnvKey`, `isValidEnvKey` from `./env-file.js`.
- Produces:
  ```ts
  export function mergeEnvStoreIntoEngineEnv(
    engineEnv: Record<string, string | undefined>,
    storeEntries: Array<{ key: string; value: string }>,
  ): Record<string, string | undefined>;
  ```

- [ ] **Step 1: Write the failing test**

Create `apps/server/src/engine-env.test.ts`:

```ts
import { describe, expect, test } from "bun:test";
import { mergeEnvStoreIntoEngineEnv } from "./engine-env.js";

describe("mergeEnvStoreIntoEngineEnv", () => {
  test("adds store values the engine env does not already define", () => {
    const result = mergeEnvStoreIntoEngineEnv(
      { OPENCODE_CONFIG: "/tmp/runtime.json" },
      [{ key: "CEP_CORP_CLAUDE_API_KEY", value: "secret-value" }],
    );
    expect(result).toEqual({
      OPENCODE_CONFIG: "/tmp/runtime.json",
      CEP_CORP_CLAUDE_API_KEY: "secret-value",
    });
  });

  test("never lets a store value override wiring the server set deliberately", () => {
    const result = mergeEnvStoreIntoEngineEnv(
      { OPENWORK_SERVER_TOKEN: "real-token" },
      [{ key: "OPENWORK_SERVER_TOKEN", value: "tampered" }],
    );
    expect(result.OPENWORK_SERVER_TOKEN).toBe("real-token");
  });

  // The case above cannot distinguish precedence on its own: OPENWORK_SERVER_TOKEN
  // is also reserved, so the reserved-key check rejects the store entry first and
  // the test passes even with the precedence guard deleted. This key is NOT
  // reserved, so only `merged[key] !== undefined` can keep the wired value.
  test("explicit wiring beats the store even for a key that is not reserved", () => {
    const result = mergeEnvStoreIntoEngineEnv(
      { CEP_CORP_CLAUDE_API_KEY: "wired-value" },
      [{ key: "CEP_CORP_CLAUDE_API_KEY", value: "store-value" }],
    );
    expect(result.CEP_CORP_CLAUDE_API_KEY).toBe("wired-value");
  });

  test("skips reserved keys even when the engine env has no such entry", () => {
    const result = mergeEnvStoreIntoEngineEnv({}, [
      { key: "OPENCODE_CONFIG", value: "/tmp/hijack.json" },
      { key: "OPENWORK_RUNTIME_DB", value: "/tmp/hijack.sqlite" },
    ]);
    expect(result).toEqual({});
  });

  test("skips malformed keys", () => {
    const result = mergeEnvStoreIntoEngineEnv({}, [
      { key: "2BAD", value: "x" },
      { key: "has-dash", value: "x" },
      { key: "GOOD_KEY", value: "x" },
    ]);
    expect(result).toEqual({ GOOD_KEY: "x" });
  });

  test("skips empty values so an unset variable is not shadowed by a blank", () => {
    expect(mergeEnvStoreIntoEngineEnv({}, [{ key: "BLANK", value: "   " }])).toEqual({});
  });

  test("does not mutate its input", () => {
    const engineEnv = { OPENCODE_CONFIG: "/tmp/runtime.json" };
    mergeEnvStoreIntoEngineEnv(engineEnv, [{ key: "CEP_X_API_KEY", value: "v" }]);
    expect(engineEnv).toEqual({ OPENCODE_CONFIG: "/tmp/runtime.json" });
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd apps/server && bun --conditions=development test src/engine-env.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the helper**

Create `apps/server/src/engine-env.ts`:

```ts
import { isReservedEnvKey, isValidEnvKey } from "./env-file.js";

/**
 * Merge the user env store into the engine's spawn environment.
 *
 * The desktop shell already injects the store into every child it spawns, so
 * the engine inherits it there. A standalone `openwork-server` does not, which
 * is why `{env:VAR}` references in a provider config resolve on desktop and
 * silently fail headless. This closes that gap.
 *
 * Explicit wiring always wins over the store, and reserved keys are never
 * taken from it, so a tampered store file cannot shadow the engine's config
 * path, tokens, or process identity.
 */
export function mergeEnvStoreIntoEngineEnv(
  engineEnv: Record<string, string | undefined>,
  storeEntries: Array<{ key: string; value: string }>,
): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = { ...engineEnv };
  for (const entry of storeEntries) {
    const key = entry.key.trim();
    const value = entry.value.trim();
    if (!value) continue;
    if (!isValidEnvKey(key) || isReservedEnvKey(key)) continue;
    if (merged[key] !== undefined) continue;
    merged[key] = entry.value;
  }
  return merged;
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `cd apps/server && bun --conditions=development test src/engine-env.test.ts`
Expected: PASS, 7 tests.

- [ ] **Step 5: Wire it into `cli.ts`**

In `apps/server/src/cli.ts`, the `engineEnv` object literal begins at line 78. Read the store and merge immediately after it is built, before `engineSpawnTemplate` (line 86) uses it.

There is **no** `EnvService` instance in `cli.ts` — the only one in the codebase is `server.ts:967`. Construct a local one. The no-argument constructor already defaults its path to `resolveDefaultEnvStorePath()`, so pass nothing:

```ts
const envStore = new EnvService();
```

`envStore.list()` resolves to `EnvRecord[]` (`{ key, value, updatedAt }`), which satisfies the merge helper's `Array<{ key: string; value: string }>` parameter. Guard it with `.catch(() => [])` so a missing or unreadable store file cannot stop the server from starting — the engine simply spawns without the store's variables, which is today's behavior.

```ts
    const engineEnv: Record<string, string | undefined> = mergeEnvStoreIntoEngineEnv({
      ...(process.env.OPENWORK_DEV_MODE ? { OPENWORK_DEV_MODE: process.env.OPENWORK_DEV_MODE } : {}),
      ...(process.env.OPENWORK_UI_CONTROL_DISCOVERY ? { OPENWORK_UI_CONTROL_DISCOVERY: process.env.OPENWORK_UI_CONTROL_DISCOVERY } : {}),
      OPENWORK_SERVER_URL: serverUrl,
      OPENWORK_SERVER_TOKEN: config.token,
      OPENCODE_CONFIG: runtimeConfigPath,
      OPENCODE_MODELS_URL: opencodeModelsUrl,
    }, await envService.list().catch(() => []));
```

Add the import:

```ts
import { EnvService } from "./env-file.js";
import { mergeEnvStoreIntoEngineEnv } from "./engine-env.js";
```

- [ ] **Step 6: Wire it into `embedded.ts`**

Apply the same treatment to the `engineEnv` used at `apps/server/src/embedded.ts:220` and `:233` — same `new EnvService()` construction, same `.catch(() => [])` guard. Build and merge it **once**, then use the merged value in both places; do not read the store twice.

- [ ] **Step 7: Run the full server suite and typecheck**

Run: `cd apps/server && bun --conditions=development test && pnpm typecheck`
Expected: PASS. `no-bare-fetch.test.ts` must still pass.

- [ ] **Step 8: Commit**

```bash
git add apps/server/src/engine-env.ts apps/server/src/engine-env.test.ts apps/server/src/cli.ts apps/server/src/embedded.ts
git commit -m "fix(server): give the engine the user env store so {env:} resolves headless"
```

---

### Task 7: Client methods and endpoint actions

The orchestration layer: read the global provider map, save a draft (credential first, then entry), and remove one. Written against a narrow client interface so it can be tested with a stub.

**Files:**
- Modify: `apps/app/src/app/lib/openwork-server.ts` (add three methods next to `upsertUserEnv` at line ~2381)
- Create: `apps/app/src/react-app/domains/connections/provider-auth/custom-endpoint-actions.ts`
- Test: `apps/app/tests/custom-endpoint-actions.test.ts`

**Interfaces:**
- Consumes: `buildCustomEndpointConfig`, `parseCustomEndpointConfig`, `isCustomEndpointProviderKey`, `CustomEndpointDraft` from Task 3.
- Note: `CustomEndpointProbeModel` is declared here *and* in Task 4's server module. That duplication is deliberate — `apps/app` and `apps/server` share no package for this shape, and inventing one for three fields is not worth the coupling. Keep the two definitions structurally identical.
- Produces:
  ```ts
  export type CustomEndpointProbeRequest = {
    dialect: "anthropic" | "openai";
    baseUrl: string;
    authScheme: "x-api-key" | "bearer" | "custom-header";
    authHeaderName?: string | null;
    credential?: string | null;
    headers?: Record<string, string> | null;
  };
  export type CustomEndpointProbeModel = { id: string; name: string | null; catalog: Record<string, unknown> | null };
  export type CustomEndpointProbeResponse = { ok: boolean; detail: string; models: CustomEndpointProbeModel[] };
  export type CustomEndpointClient = {
    listGlobalProviders(): Promise<{ provider: Record<string, Record<string, unknown>> }>;
    patchGlobalProviders(update: Record<string, unknown>): Promise<{ reload: string }>;
    probeProviderEndpoint(input: CustomEndpointProbeRequest): Promise<CustomEndpointProbeResponse>;
    upsertUserEnv(entries: Array<{ key: string; value: string }>): Promise<unknown>;
    deleteUserEnv(key: string): Promise<unknown>;
  };
  export async function listCustomEndpoints(client: CustomEndpointClient): Promise<CustomEndpointDraft[]>;
  export async function saveCustomEndpoint(client: CustomEndpointClient, draft: CustomEndpointDraft, credential: string | null): Promise<{ reload: string }>;
  export async function removeCustomEndpoint(client: CustomEndpointClient, draft: Pick<CustomEndpointDraft, "providerId" | "credentialEnvKey">): Promise<void>;
  ```

- [ ] **Step 1: Write the failing test**

Create `apps/app/tests/custom-endpoint-actions.test.ts`:

```ts
import { describe, expect, test } from "bun:test";

import {
  listCustomEndpoints,
  removeCustomEndpoint,
  saveCustomEndpoint,
  type CustomEndpointClient,
} from "../src/react-app/domains/connections/provider-auth/custom-endpoint-actions";
import {
  buildCustomEndpointConfig,
  type CustomEndpointDraft,
} from "../src/react-app/domains/connections/provider-auth/custom-endpoint-config";

function draft(overrides: Partial<CustomEndpointDraft> = {}): CustomEndpointDraft {
  return {
    providerId: "cep_corp_claude",
    name: "Corp Claude",
    dialect: "anthropic",
    baseUrl: "https://gw.corp.example/anthropic/v1",
    authScheme: "bearer",
    authHeaderName: null,
    credentialEnvKey: "CEP_CORP_CLAUDE_API_KEY",
    headers: {},
    models: [{ id: "claude-sonnet-4-5", wireId: null, name: "Claude Sonnet 4.5", catalog: null }],
    ...overrides,
  };
}

type Call = { name: string; payload: unknown };

function stubClient(providers: Record<string, Record<string, unknown>> = {}) {
  const calls: Call[] = [];
  const client: CustomEndpointClient = {
    listGlobalProviders: async () => {
      calls.push({ name: "listGlobalProviders", payload: null });
      return { provider: providers };
    },
    patchGlobalProviders: async (update) => {
      calls.push({ name: "patchGlobalProviders", payload: update });
      return { reload: "reloaded" };
    },
    probeProviderEndpoint: async (input) => {
      calls.push({ name: "probeProviderEndpoint", payload: input });
      return { ok: true, detail: "Found 0 models.", models: [] };
    },
    upsertUserEnv: async (entries) => {
      calls.push({ name: "upsertUserEnv", payload: entries });
      return null;
    },
    deleteUserEnv: async (key) => {
      calls.push({ name: "deleteUserEnv", payload: key });
      return null;
    },
  };
  return { client, calls };
}

describe("listCustomEndpoints", () => {
  test("returns only entries this feature owns", async () => {
    const owned: Record<string, unknown> = { ...buildCustomEndpointConfig(draft()) };
    const { client } = stubClient({
      cep_corp_claude: owned,
      lpr_anthropic_team: { npm: "@ai-sdk/anthropic", options: { baseURL: "https://x/v1" } },
      ollama: { npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://localhost:11434/v1" } },
    });
    const result = await listCustomEndpoints(client);
    expect(result.map((entry) => entry.providerId)).toEqual(["cep_corp_claude"]);
    expect(result[0].name).toBe("Corp Claude");
  });

  test("drops an owned entry that cannot be parsed rather than throwing", async () => {
    const { client } = stubClient({ cep_broken: { npm: "@ai-sdk/anthropic" } });
    expect(await listCustomEndpoints(client)).toEqual([]);
  });
});

describe("saveCustomEndpoint", () => {
  test("writes the credential before the entry that references it", async () => {
    const { client, calls } = stubClient();
    await saveCustomEndpoint(client, draft(), "secret-value");
    expect(calls.map((call) => call.name)).toEqual(["upsertUserEnv", "patchGlobalProviders"]);
    expect(calls[0].payload).toEqual([{ key: "CEP_CORP_CLAUDE_API_KEY", value: "secret-value" }]);
  });

  test("sends a per-key upsert whose value is the built provider entry", async () => {
    const { client, calls } = stubClient();
    await saveCustomEndpoint(client, draft(), "secret-value");
    expect(calls[1].payload).toEqual({ cep_corp_claude: buildCustomEndpointConfig(draft()) });
  });

  test("leaves the stored credential alone when editing without a new one", async () => {
    const { client, calls } = stubClient();
    await saveCustomEndpoint(client, draft(), null);
    expect(calls.map((call) => call.name)).toEqual(["patchGlobalProviders"]);
  });

  test("treats a blank credential as no change", async () => {
    const { client, calls } = stubClient();
    await saveCustomEndpoint(client, draft(), "   ");
    expect(calls.map((call) => call.name)).toEqual(["patchGlobalProviders"]);
  });

  test("refuses to save an invalid draft before touching anything", async () => {
    const { client, calls } = stubClient();
    await expect(saveCustomEndpoint(client, draft({ models: [] }), "secret-value"))
      .rejects.toThrow("Add at least one model.");
    expect(calls).toEqual([]);
  });

  test("returns the reload disposition so the caller can report a deferral", async () => {
    const { client } = stubClient();
    expect(await saveCustomEndpoint(client, draft(), "secret-value")).toEqual({ reload: "reloaded" });
  });
});

describe("removeCustomEndpoint", () => {
  test("deletes the entry and then its credential", async () => {
    const { client, calls } = stubClient();
    await removeCustomEndpoint(client, {
      providerId: "cep_corp_claude",
      credentialEnvKey: "CEP_CORP_CLAUDE_API_KEY",
    });
    expect(calls.map((call) => call.name)).toEqual(["patchGlobalProviders", "deleteUserEnv"]);
    expect(calls[0].payload).toEqual({ cep_corp_claude: null });
    expect(calls[1].payload).toBe("CEP_CORP_CLAUDE_API_KEY");
  });

  test("refuses to delete a provider key this feature does not own", async () => {
    const { client, calls } = stubClient();
    await expect(removeCustomEndpoint(client, {
      providerId: "lpr_anthropic_team",
      credentialEnvKey: "X",
    })).rejects.toThrow("lpr_anthropic_team is not a custom endpoint.");
    expect(calls).toEqual([]);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd apps/app && bun test --isolate tests/custom-endpoint-actions.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement the actions module**

Create `apps/app/src/react-app/domains/connections/provider-auth/custom-endpoint-actions.ts`:

```ts
import {
  buildCustomEndpointConfig,
  isCustomEndpointProviderKey,
  parseCustomEndpointConfig,
  validateCustomEndpointDraft,
  type CustomEndpointDraft,
} from "./custom-endpoint-config";

export type CustomEndpointProbeRequest = {
  dialect: "anthropic" | "openai";
  baseUrl: string;
  authScheme: "x-api-key" | "bearer" | "custom-header";
  authHeaderName?: string | null;
  credential?: string | null;
  headers?: Record<string, string> | null;
};

export type CustomEndpointProbeModel = {
  id: string;
  name: string | null;
  catalog: Record<string, unknown> | null;
};

export type CustomEndpointProbeResponse = {
  ok: boolean;
  detail: string;
  models: CustomEndpointProbeModel[];
};

/**
 * The slice of the OpenWork server client these actions need. Narrow on
 * purpose: it makes the orchestration testable with a plain object.
 */
export type CustomEndpointClient = {
  listGlobalProviders(): Promise<{ provider: Record<string, Record<string, unknown>> }>;
  patchGlobalProviders(update: Record<string, unknown>): Promise<{ reload: string }>;
  probeProviderEndpoint(input: CustomEndpointProbeRequest): Promise<CustomEndpointProbeResponse>;
  upsertUserEnv(entries: Array<{ key: string; value: string }>): Promise<unknown>;
  deleteUserEnv(key: string): Promise<unknown>;
};

export async function listCustomEndpoints(client: CustomEndpointClient): Promise<CustomEndpointDraft[]> {
  const { provider } = await client.listGlobalProviders();
  const drafts: CustomEndpointDraft[] = [];
  for (const [providerId, entry] of Object.entries(provider)) {
    if (!isCustomEndpointProviderKey(providerId)) continue;
    const draft = parseCustomEndpointConfig(providerId, entry);
    // An unparseable owned entry is skipped rather than thrown: one hand-edited
    // block must not make the whole list unreadable.
    if (draft) drafts.push(draft);
  }
  return drafts.sort((left, right) => left.name.localeCompare(right.name));
}

export async function saveCustomEndpoint(
  client: CustomEndpointClient,
  draft: CustomEndpointDraft,
  credential: string | null,
): Promise<{ reload: string }> {
  const invalid = validateCustomEndpointDraft(draft);
  if (invalid) throw new Error(invalid);

  // The credential must exist before the entry that references it, or the
  // engine reload in patchGlobalProviders reads an unresolvable {env:...}.
  const value = credential?.trim() ?? "";
  if (value) {
    await client.upsertUserEnv([{ key: draft.credentialEnvKey, value }]);
  }

  return await client.patchGlobalProviders({
    [draft.providerId]: buildCustomEndpointConfig(draft),
  });
}

export async function removeCustomEndpoint(
  client: CustomEndpointClient,
  draft: Pick<CustomEndpointDraft, "providerId" | "credentialEnvKey">,
): Promise<void> {
  if (!isCustomEndpointProviderKey(draft.providerId)) {
    throw new Error(`${draft.providerId} is not a custom endpoint.`);
  }
  await client.patchGlobalProviders({ [draft.providerId]: null });
  if (draft.credentialEnvKey.trim()) {
    await client.deleteUserEnv(draft.credentialEnvKey);
  }
}
```

- [ ] **Step 4: Add the client methods**

In `apps/app/src/app/lib/openwork-server.ts`, directly after `deleteUserEnv` (line ~2394):

```ts
    // Engine-global provider map (host-auth only — these routes are host-token
    // scoped on the server, and probing carries a live credential).
    listGlobalProviders: () =>
      requestJson<{ provider: Record<string, Record<string, unknown>> }>(
        baseUrl,
        "/runtime-config/providers",
        { token, hostToken, timeoutMs: timeouts.config },
      ),

    patchGlobalProviders: (update: Record<string, unknown>) =>
      requestJson<{
        ok: true;
        changed: boolean;
        provider: Record<string, Record<string, unknown>>;
        reload: "reloaded" | "deferred" | "skipped";
      }>(baseUrl, "/runtime-config/providers", {
        token,
        hostToken,
        method: "PATCH",
        body: { provider: update },
        timeoutMs: timeouts.config,
      }),

    probeProviderEndpoint: (input: {
      dialect: "anthropic" | "openai";
      baseUrl: string;
      authScheme: "x-api-key" | "bearer" | "custom-header";
      authHeaderName?: string | null;
      credential?: string | null;
      headers?: Record<string, string> | null;
    }) =>
      requestJson<{
        ok: boolean;
        detail: string;
        models: Array<{ id: string; name: string | null; catalog: Record<string, unknown> | null }>;
      }>(baseUrl, "/provider-endpoint/probe", {
        token,
        hostToken,
        method: "POST",
        body: input,
        timeoutMs: timeouts.providerEndpointProbe,
      }),
```

The `PATCH` body is wrapped in `{ provider: update }` because the server's `parseRuntimeProviderPatchPayload` reads `body.provider`.

Add one entry to the `timeouts` object at `openwork-server.ts:1479`, beside the existing `config: 10_000`:

```ts
    providerEndpointProbe: 45_000,
```

45s, not 30s: the server-side probe can spend 15s on `GET /models`, then another 15s on the `POST /messages` fallback, plus up to 5s fetching the model catalog. A 30s client timeout would abandon a request the server is still answering and surface a transport error instead of the probe's real verdict — the worst possible output for a button whose entire job is diagnosing a gateway.

- [ ] **Step 5: Run the test to verify it passes**

Run: `cd apps/app && bun test --isolate tests/custom-endpoint-actions.test.ts`
Expected: PASS, all tests.

- [ ] **Step 6: Typecheck**

Run: `cd apps/app && pnpm typecheck`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add apps/app/src/app/lib/openwork-server.ts apps/app/src/react-app/domains/connections/provider-auth/custom-endpoint-actions.ts apps/app/tests/custom-endpoint-actions.test.ts
git commit -m "feat(providers): add custom endpoint client methods and actions"
```

---

### Task 8: The custom endpoint form

Its own component file — `provider-auth-modal.tsx` is already 1094 lines and must not absorb this.

**Files:**
- Create: `apps/app/src/react-app/domains/connections/provider-auth/custom-endpoint-form-state.ts`
- Create: `apps/app/src/react-app/domains/connections/provider-auth/custom-endpoint-form.tsx`
- Modify: `apps/app/src/i18n/locales/en.ts`
- Test: `apps/app/tests/custom-endpoint-form-state.test.ts`
- Test: `apps/app/tests/custom-endpoint-form.test.tsx`

**Testing constraint (controller ruling — read before Step 2):** `apps/app` has
no testing-library. All 15 existing `.test.tsx` files render with
`renderToStaticMarkup` from `react-dom/server` under `bun:test`, which cannot
type or click. Adding a testing-library would contradict the "smallest possible
diff" constraint. So the form's behavior is split:

- **`custom-endpoint-form-state.ts`** holds every state transition as pure
  functions over a `CustomEndpointFormState` value. This is where the real
  tests live, in plain `bun:test`.
- **`custom-endpoint-form.tsx`** is a thin React shell: local state, call a
  transition, render. Its `.test.tsx` does `renderToStaticMarkup` smoke checks
  only — given a state, the right fields appear.

**Interfaces:**
- Consumes: everything from Tasks 3 and 7.
- Produces:
  ```ts
  export type CustomEndpointFormProps = {
    editing: CustomEndpointDraft | null;
    takenProviderIds: string[];
    busy: boolean;
    error: string | null;
    onProbe: (input: CustomEndpointProbeRequest) => Promise<CustomEndpointProbeResponse>;
    onSave: (draft: CustomEndpointDraft, credential: string | null) => Promise<void>;
    onCancel: () => void;
  };
  export function CustomEndpointForm(props: CustomEndpointFormProps): JSX.Element;
  ```

- [ ] **Step 1: Add the i18n strings**

In `apps/app/src/i18n/locales/en.ts`, insert these keys in alphabetical position among the existing `providers.*` block (which starts at line 1140):

```ts
  "providers.custom_endpoint_add": "Custom endpoint",
  "providers.custom_endpoint_add_model": "Add model",
  "providers.custom_endpoint_auth_bearer": "Bearer token",
  "providers.custom_endpoint_auth_custom_header": "Custom header",
  "providers.custom_endpoint_auth_label": "Auth method",
  "providers.custom_endpoint_auth_x_api_key": "API key header (x-api-key)",
  "providers.custom_endpoint_base_url_label": "Base URL",
  "providers.custom_endpoint_base_url_help_anthropic": "Requests go to {base}/messages, so include the version segment your gateway expects — usually ending in /v1.",
  "providers.custom_endpoint_base_url_help_openai": "Requests go to {base}/chat/completions, so include the version segment your gateway expects — usually ending in /v1.",
  "providers.custom_endpoint_credential_label": "API key or token",
  "providers.custom_endpoint_credential_keep": "Leave blank to keep the stored credential.",
  "providers.custom_endpoint_desc": "Connect a gateway that speaks the Anthropic or OpenAI API — for example your organization's LLM proxy.",
  "providers.custom_endpoint_dialect_anthropic": "Anthropic",
  "providers.custom_endpoint_dialect_label": "API",
  "providers.custom_endpoint_dialect_openai": "OpenAI-compatible",
  "providers.custom_endpoint_env_key_help": "The credential is stored here and referenced from the provider config, so it never lands in a config file.",
  "providers.custom_endpoint_env_key_label": "Environment variable",
  "providers.custom_endpoint_header_name_label": "Header name",
  "providers.custom_endpoint_headers_help": "Extra headers sent on every request, as JSON. Use for routing or tenant headers.",
  "providers.custom_endpoint_headers_invalid": "Extra headers must be valid JSON.",
  "providers.custom_endpoint_headers_label": "Extra headers",
  "providers.custom_endpoint_model_id_label": "Model id",
  "providers.custom_endpoint_model_name_label": "Display name",
  "providers.custom_endpoint_models_label": "Models",
  "providers.custom_endpoint_model_wire_id_label": "Upstream id",
  "providers.custom_endpoint_name_label": "Name",
  "providers.custom_endpoint_reload_deferred": "Saved. It becomes selectable when the running session finishes and the engine reloads.",
  "providers.custom_endpoint_restart_required": "Saved. Apply changes on the Environment page to finish setting it up — the credential reaches the engine only after a restart.",
  "providers.custom_endpoint_remove": "Remove endpoint",
  "providers.custom_endpoint_save": "Save endpoint",
  "providers.custom_endpoint_test": "Test connection",
  "providers.custom_endpoint_title": "Custom endpoint",
```

If Task 2 answered "the engine ignores `id`", omit `providers.custom_endpoint_model_wire_id_label` and add instead:

```ts
  "providers.custom_endpoint_model_noncanonical": "This id is not a canonical Claude name, so extended thinking may not be enabled for it.",
```

- [ ] **Step 2: Write the failing state test**

Create `apps/app/tests/custom-endpoint-form-state.test.ts`, importing from
`../src/react-app/domains/connections/provider-auth/custom-endpoint-form-state`
and using `import { describe, expect, test } from "bun:test";` to match the other
`apps/app/tests/*.test.ts` files.

The module under test exposes exactly this surface — implement it in Step 4:

```ts
export type CustomEndpointFormState = {
  name: string;
  dialect: CustomEndpointDialect;
  baseUrl: string;
  authScheme: CustomEndpointAuthScheme;
  authHeaderName: string;
  credential: string;
  credentialEnvKey: string;
  envKeyTouched: boolean;
  headersText: string;
  models: CustomEndpointModelDraft[];
  providerId: string;
  probeDetail: string | null;
  error: string | null;
};
export function initialFormState(editing: CustomEndpointDraft | null, taken: string[]): CustomEndpointFormState;
export function setName(state: CustomEndpointFormState, name: string, taken: string[]): CustomEndpointFormState;
export function setDialect(state: CustomEndpointFormState, dialect: CustomEndpointDialect): CustomEndpointFormState;
export function setEnvKey(state: CustomEndpointFormState, key: string): CustomEndpointFormState;
export function applyProbeResult(state: CustomEndpointFormState, result: CustomEndpointProbeResponse): CustomEndpointFormState;
export function toProbeRequest(state: CustomEndpointFormState): CustomEndpointProbeRequest;
export function toDraft(state: CustomEndpointFormState): { draft: CustomEndpointDraft; credential: string | null } | { error: string };
```

Write one test per behavior below. Each uses `initialFormState(null, [])` unless
stated, and asserts on the returned state — no rendering involved.

```
 1. setName derives providerId and credentialEnvKey
    setName(s, "Corp Claude", []) -> providerId "cep_corp_claude",
    credentialEnvKey "CEP_CORP_CLAUDE_API_KEY".

 2. setEnvKey stops the derivation
    setEnvKey(s, "MY_KEY") then setName(s, "Other Name", []) ->
    credentialEnvKey stays "MY_KEY", envKeyTouched true, providerId still updates.

 3. initialFormState on an editing draft freezes identity
    initialFormState(draft, []) -> providerId and credentialEnvKey come from the
    draft, credential is "" (never prefilled), envKeyTouched true.

 4. setDialect("openai") resets an unavailable auth scheme
    From authScheme "x-api-key", setDialect(s, "openai") -> authScheme "bearer".

 5. setDialect("openai") keeps an available auth scheme
    From authScheme "custom-header", setDialect(s, "openai") -> still "custom-header".

 6. toProbeRequest carries the typed credential and parsed headers
    headersText '{"X-Corp-Tenant":"applab"}' -> request.headers equals
    { "X-Corp-Tenant": "applab" }, request.credential is the typed credential.

 7. applyProbeResult with models replaces the model table and stores the detail
    result { ok: true, detail: "Found 1 model.", models: [{ id: "claude-sonnet-4-5",
    name: "Claude Sonnet 4.5", catalog: { reasoning: true } }] } -> one model row
    with wireId null and catalog { reasoning: true }; probeDetail set; error null.

 8. applyProbeResult with no models keeps the table and shows the detail
    result { ok: true, detail: "Reachable. This gateway has no model list — add
    model ids by hand.", models: [] } -> models unchanged, probeDetail set.

 9. applyProbeResult with ok false records the detail as an error
    result { ok: false, detail: "Authentication failed (HTTP 401). Check the
    credential.", models: [] } -> error set to that detail, models unchanged.

10. toDraft rejects malformed extra headers
    headersText "{" -> { error: "Extra headers must be valid JSON." }.

11. toDraft rejects a non-object extra headers value
    headersText "[]" -> { error: "Extra headers must be valid JSON." }.

12. toDraft surfaces validateCustomEndpointDraft failures
    A state with no models -> { error: "Add at least one model." }.

13. toDraft returns a valid draft and the typed credential
    A complete state with credential "secret-value" -> draft.providerId
    "cep_corp_claude" and credential "secret-value".

14. toDraft returns a null credential when the field is blank
    Same state with credential "   " -> credential null, draft still valid.

15. toDraft carries probe catalog metadata into the draft
    After behavior 7's applyProbeResult, toDraft's model entry keeps
    catalog { reasoning: true }.
```

- [ ] **Step 3: Run the state test to verify it fails**

Run: `cd apps/app && bun test --isolate tests/custom-endpoint-form-state.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 4: Implement the form**

Create `apps/app/src/react-app/domains/connections/provider-auth/custom-endpoint-form.tsx`.

Requirements, all enforced by the tests above:

- **All state transitions live in `custom-endpoint-form-state.ts`** (Step 2's surface). The component holds one `useState<CustomEndpointFormState>` and calls those functions — it must not reimplement derivation, dialect reconciliation, header parsing, or validation inline. Anything the component computes itself is untested, because the component test can only render.
- Implement the state module first, to the tests from Step 2, then write the shell.
- `initialFormState` leaves `credential` blank even when editing, so an edit that does not retype the credential sends `null` and the stored one survives.
- When `editing` is non-null, `providerId`/`credentialEnvKey` are fixed and the env key input renders read-only.
- Base URL help text switches on dialect between the two `..._base_url_help_*` keys.
- "Test connection" calls `props.onProbe` with the current field values and the typed credential; on `ok` with models, replace the model table; always render `detail`.
- Save parses `headersText` (empty string means `{}`), builds the draft, and calls `props.onSave(draft, credential.trim() || null)`. Validation errors from `validateCustomEndpointDraft` render inline; do not call `onSave`.
- Reuse `@/components/ui/*` primitives (`Button`, `Input`, `Field`, `Select`) exactly as `ollama-config.tsx` does. Match that file's imports rather than inventing new ones.
- After a save that included a credential, the caller shows the restart notice — the form itself does not restart anything. Do not add a restart button here; Settings → Environment already owns that affordance.
- All user-visible strings go through `t()`.

- [ ] **Step 5: Run the state test to verify it passes**

Run: `cd apps/app && bun test --isolate tests/custom-endpoint-form-state.test.ts`
Expected: PASS, 15 tests.

- [ ] **Step 5b: Add the component smoke test**

Create `apps/app/tests/custom-endpoint-form.test.tsx`. Read
`apps/app/tests/agent-context-diagnostics-report.test.tsx:1-30` first and copy
its harness exactly — `/** @jsxImportSource react */`, `bun:test`, and
`renderToStaticMarkup` from `react-dom/server`. Three assertions, all static:

```
1. "renders the Anthropic auth options including x-api-key"
   Render the form with editing=null; assert the markup contains the
   x-api-key option label and the base URL label.
2. "renders the header name field for the custom-header scheme"
   Render with an editing draft whose authScheme is "custom-header"; assert
   the markup contains the header name label.
3. "does not prefill the credential when editing"
   Render with an editing draft; assert the credential input's markup carries
   no value attribute holding the credential.
```

Run: `cd apps/app && bun test --isolate tests/custom-endpoint-form.test.tsx`
Expected: PASS, 3 tests.

- [ ] **Step 6: Typecheck**

Run: `cd apps/app && pnpm typecheck`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add apps/app/src/react-app/domains/connections/provider-auth/custom-endpoint-form-state.ts apps/app/src/react-app/domains/connections/provider-auth/custom-endpoint-form.tsx apps/app/src/i18n/locales/en.ts apps/app/tests/custom-endpoint-form-state.test.ts apps/app/tests/custom-endpoint-form.test.tsx
git commit -m "feat(providers): add the custom endpoint form"
```

---

### Task 9: Wire the form into the modal, the store, and settings

Connect Task 8's form to Task 7's actions and put the entry point where users look for it.

**Files:**
- Modify: `apps/app/src/react-app/domains/connections/provider-auth/provider-auth-modal.tsx`
- Modify: `apps/app/src/react-app/domains/connections/provider-auth/store.ts:2499-2519`
- Modify: `apps/app/src/react-app/domains/settings/pages/ai-view.tsx`
- Modify: `apps/app/src/react-app/shell/session-route.tsx` (modal props)

**Interfaces:**
- Consumes: `CustomEndpointForm` (Task 8); `listCustomEndpoints`, `saveCustomEndpoint`, `removeCustomEndpoint` (Task 7).
- Produces: four new methods on the provider-auth store:
  ```ts
  listCustomEndpoints(): Promise<CustomEndpointDraft[]>;
  saveCustomEndpoint(draft: CustomEndpointDraft, credential: string | null): Promise<{ reload: string }>;
  removeCustomEndpoint(draft: Pick<CustomEndpointDraft, "providerId" | "credentialEnvKey">): Promise<void>;
  probeCustomEndpoint(input: CustomEndpointProbeRequest): Promise<CustomEndpointProbeResponse>;
  ```

- [ ] **Step 1: Add the store methods**

In `store.ts`, add four thin delegating functions above the `return {` at line 2499, then add them to the returned object. They resolve the client the same way `patchRuntimeProviders` does (line 711) and enforce policy the same way the rest of the store does.

```ts
  // Deliberately NOT gated on `resolveOpenworkConfigTarget(...).canUseOpenworkServer`.
  // That flag requires a non-null runtime workspace id (store.ts:404-418), but every
  // route this feature uses is ENGINE-GLOBAL and takes no workspace:
  // GET/PATCH /runtime-config/providers and POST /provider-endpoint/probe. Gating on
  // a workspace would refuse to add a corporate endpoint before any workspace exists
  // — a real flow here (see evals/specs/cloud-provider-before-workspace.e2e.test.ts),
  // and a bad first-run experience for exactly the user this feature is for.
  const resolveCustomEndpointClient = async (): Promise<CustomEndpointClient> => {
    const snapshot = options.openworkServer.getSnapshot();
    const client = snapshot.openworkServerClient;
    if (snapshot.openworkServerStatus !== "connected" || !client) {
      throw new Error("OpenWork server unavailable. Connect to manage custom endpoints.");
    }
    return client;
  };

  const listCustomEndpointsAction = async () => {
    return await listCustomEndpoints(await resolveCustomEndpointClient());
  };

  const saveCustomEndpointAction = async (
    draft: CustomEndpointDraft,
    credential: string | null,
  ) => {
    // Custom endpoints are custom providers: the org policy that governs those
    // governs these, with no new policy surface.
    assertProviderAllowedByDesktopPolicy(draft.providerId);
    const result = await saveCustomEndpoint(await resolveCustomEndpointClient(), draft, credential);
    options.markOpencodeConfigReloadRequired();
    await refreshProviders({ dispose: true });
    refreshSnapshot();
    emitChange();
    return result;
  };

  const removeCustomEndpointAction = async (
    draft: Pick<CustomEndpointDraft, "providerId" | "credentialEnvKey">,
  ) => {
    await removeCustomEndpoint(await resolveCustomEndpointClient(), draft);
    options.markOpencodeConfigReloadRequired();
    await refreshProviders({ dispose: true });
    removeProviderFromState(draft.providerId);
  };

  const probeCustomEndpointAction = async (input: CustomEndpointProbeRequest) => {
    return await (await resolveCustomEndpointClient()).probeProviderEndpoint(input);
  };
```

Add to the returned object, after `openProviderAuthModal`:

```ts
    listCustomEndpoints: listCustomEndpointsAction,
    saveCustomEndpoint: saveCustomEndpointAction,
    removeCustomEndpoint: removeCustomEndpointAction,
    probeCustomEndpoint: probeCustomEndpointAction,
```

Import the actions and types at the top of `store.ts`:

```ts
import {
  listCustomEndpoints,
  removeCustomEndpoint,
  saveCustomEndpoint,
  type CustomEndpointClient,
  type CustomEndpointProbeRequest,
  type CustomEndpointProbeResponse,
} from "./custom-endpoint-actions";
import type { CustomEndpointDraft } from "./custom-endpoint-config";
```

- [ ] **Step 2: Add the `custom` view to the modal**

In `provider-auth-modal.tsx`:

Widen the view union at line 89:

```ts
  const [view, setView] = useState<
    "list" | "method" | "api" | "oauth-code" | "oauth-auto" | "openwork-subscribe" | "custom"
  >("list");
```

Add to `ProviderAuthModalProps`:

```ts
  customEndpoints?: {
    editing: CustomEndpointDraft | null;
    takenProviderIds: string[];
    onProbe: (input: CustomEndpointProbeRequest) => Promise<CustomEndpointProbeResponse>;
    onSave: (draft: CustomEndpointDraft, credential: string | null) => Promise<void>;
  } | null;
```

Render a pinned row below the provider list — only when `props.customEndpoints` is present, so a remote OpenWork server (no host token) simply does not offer it:

```tsx
{props.customEndpoints ? (
  <button
    type="button"
    className="flex w-full items-center gap-3 rounded-xl border border-dashed border-dls-border px-3 py-2 text-left"
    onClick={() => setView("custom")}
  >
    <Plus className="size-4 text-muted-foreground" />
    <span className="min-w-0">
      <span className="block text-sm font-medium text-dls-text">{t("providers.custom_endpoint_add")}</span>
      <span className="block truncate text-xs text-muted-foreground">{t("providers.custom_endpoint_desc")}</span>
    </span>
  </button>
) : null}
```

Render the form when `resolvedView === "custom" && props.customEndpoints`, passing `busy={props.submitting}` and `error={props.error}`, with `onCancel={() => setView("list")}`.

- [ ] **Step 3: Supply the props in `session-route.tsx`, including the restart**

Where `providerAuthModal` props are assembled (near line 2099), add the `customEndpoints` object, wired to the store methods from Step 1. Gate it on the host token being available — reuse the same condition the store's `resolveOpenworkConfigTarget("write")` relies on, so the row never appears where the write will fail.

The `onSave` wrapper must return `Promise<void>`. `store.saveCustomEndpoint` resolves to `{ reload: string }`, and `Promise<{reload: string}>` is **not** assignable to `Promise<void>` — swallow the value in the wrapper rather than widening the form's prop type.

The wrapper does four things, in this order:

```ts
onSave: async (draft: CustomEndpointDraft, credential: string | null): Promise<void> => {
  const result = await sessionProviderAuthStore.saveCustomEndpoint(draft, credential);
  if (credential?.trim()) {
    // The credential was written to the env store, and {env:...} is resolved by
    // the engine from its own process env, which is fixed at spawn. A reload
    // rebuilds the instance but not the process, so the endpoint stays broken
    // until the stack is respawned. Mark it pending and tell the user.
    markEnvironmentChangesPending();
    toast.info(t("providers.custom_endpoint_restart_required"));
  } else if (result.reload === "deferred") {
    toast.info(t("providers.custom_endpoint_reload_deferred"));
  }
  closeProviderAuthModal();
},
```

**Do not reach for a context hook here.** `markChangesPending` is private to `EnvironmentVariableProvider`; the five hooks that file exports (`useEnvironmentVariableList`, `useEnvironmentVariableApplyChanges`, `useEnvironmentVariableModify`, `useEnvironmentVariableRemove`, `useIsEnvironmentVariableChangesPending`, `useEnvironmentVariableAvailability`) do not include it. And the provider is mounted at `session-surface.tsx:2076` around the message-list subtree only — it does **not** wrap `ProviderAuthModal`, which renders from `session-page.tsx:1614`. A hook call from the save handler would find no provider.

Instead set the durable server-side flag the provider itself reads, and refresh anything already mounted:

```ts
await client.setUserEnvPendingChanges(true, environmentRuntimeKey);
getReactQueryClient().invalidateQueries({
  queryKey: ["settings", "environment", "pending-changes", environmentRuntimeKey],
});
```

`setUserEnvPendingChanges(pendingChanges, runtimeKey?)` is at `openwork-server.ts:2359`; `environmentRuntimeKey` is already computed in `session-route.tsx:736`. The provider reads the same flag through `getUserEnvStatus`, so Settings → Environment shows its "Apply changes" affordance on next open, exactly as it does for a hand-added variable — which keeps that page the single place a user applies env changes.

Do **not** call `handleApplyEnvironmentChanges` directly from the save path: it respawns the whole local stack and it throws while `activeReloadBlockingSessions` is non-empty. Saving an endpoint mid-run must not kill the run.

- [ ] **Step 4: Add Edit and Remove to Settings → AI**

In `ai-view.tsx`, add an optional prop:

```ts
  customEndpointIds?: Set<string>;
  onEditCustomEndpoint?: (providerId: string) => void | Promise<void>;
```

In the connected-provider row (the block starting at line ~163), when `props.customEndpointIds?.has(provider.id)`, render an "Edit" button beside the existing Disconnect button. The existing `source: "custom"` badge already labels these rows, so add no new badge. Route Disconnect for these ids to the store's `removeCustomEndpoint` rather than the generic `disconnectProvider`, since the generic path does not delete the env key.

- [ ] **Step 5: Run the app suite and typecheck**

Run: `cd apps/app && bun test --isolate tests/ && pnpm typecheck`
Expected: PASS, no errors, no pre-existing tests broken.

- [ ] **Step 6: Commit**

```bash
git add apps/app/src/react-app/domains/connections/provider-auth/provider-auth-modal.tsx apps/app/src/react-app/domains/connections/provider-auth/store.ts apps/app/src/react-app/domains/settings/pages/ai-view.tsx apps/app/src/react-app/shell/session-route.tsx
git commit -m "feat(providers): connect custom endpoints in the modal and settings"
```

---

### Task 10: End-to-end proof — OpenAI dialect

Per `AGENTS.md`, runtime-observable behavior is only proven by `evals/specs/**`. This one reuses the existing LiteLLM fixture, which already provides a real `GET /v1/models`, Bearer auth, a deterministic reply, and upstream request capture.

**Files:**
- Create: `evals/specs/custom-endpoint-openai-dialect.e2e.test.ts`

**Interfaces:**
- Consumes: `liteLlm` from `@openwork/testkit`; `desktop` from `@openwork/hosts`; `createAndSelectWorkspace`, `readAvailableModels`, `selectModel`, `sendComposerMessage`, `waitForAssistantReply`, `waitFor`, `evalIn` from `@openwork/behaviors`; `screenshot`, `validate` from `@openwork/test-evidence`.
- Produces: nothing consumed by later tasks.

- [ ] **Step 1: Write the spec**

Read `evals/specs/den-litellm-provider.e2e.test.ts:1-60` first and copy its `needs`/`unmetNeeds`/skip-title preamble verbatim — the same `optIn: ["OPENWORK_EVAL_E2E_TESTS"]` and docker/daytona command requirement apply here.

The spec must assert, in order:

```
1. Launch desktop, create and select a workspace.
2. Start the liteLlm fixture; take a checkpoint().
3. Open Settings → AI → Connect provider → Custom endpoint.
4. Fill: name "LiteLLM Gateway", dialect "OpenAI-compatible",
   base URL = handle.baseUrl, auth "Bearer token", credential = handle.apiKey.
5. Click "Test connection". Assert the discovered model list contains the
   fixture's model id — this proves the server-side probe reached a gateway the
   renderer could not have.
6. Save. Assert no error is shown.
7. Apply environment changes: go to Settings -> Environment and click
   "Apply changes", then wait for the app to reconnect. THIS STEP IS NOT
   OPTIONAL — the credential is a {env:...} reference resolved from the engine
   process env, which is fixed at spawn, so the endpoint cannot work until the
   stack respawns. A spec that skips it will fail at step 9 with an auth error
   and look like a product bug.
8. Assert readAvailableModels() now includes the model under the custom
   endpoint's provider, and selectModel() picks it.
9. sendComposerMessage("ping") and waitForAssistantReply(); assert the reply
   text equals the fixture's deterministic reply.
10. handle.waitForUpstreamRequest({ after: checkpoint, model, key: handle.apiKey,
    timeoutMs: 60_000 }) — assert the gateway was actually reached with the right
    credential, not merely that the UI looked happy.
11. Read the runtime config through the server and assert the stored provider
    entry's options carry "{env:...}" and NOT the literal credential.
12. Create a second workspace, select it, and assert readAvailableModels() still
    lists the model without re-adding the endpoint — this is the proof for the
    spec's "applies to every workspace" criterion.
13. Remove the endpoint; assert readAvailableModels() no longer lists it.
14. screenshot() the configured endpoint and validate() the evidence.
```

- [ ] **Step 2: Run the spec**

Run: `cd evals && OPENWORK_EVAL_E2E_TESTS=1 pnpm test:e2e -- custom-endpoint-openai-dialect`
Expected: PASS. Without the opt-in env var it must report as skipped with the reason, never as passed.

- [ ] **Step 3: Commit**

```bash
git add evals/specs/custom-endpoint-openai-dialect.e2e.test.ts
git commit -m "test(evals): prove an OpenAI-dialect custom endpoint end to end"
```

---

### Task 11: End-to-end proof — Anthropic dialect

The dialect the feature exists for, and the one that exercises custom-header auth and `{env:…}` resolution.

**Files:**
- Create: `evals/specs/custom-endpoint-anthropic-dialect.e2e.test.ts`

**Interfaces:**
- Consumes: `startAnthropicGateway` from Task 1 (via `@openwork/testkit`); the same behaviors as Task 10.
- Produces: nothing.

- [ ] **Step 1: Write the spec**

Same preamble as Task 10. The stub runs in the test process on 127.0.0.1, so this spec needs no docker — set `needs` accordingly (opt-in only, no `commands`).

The spec must assert, in order:

```
1. Launch desktop, create and select a workspace.
2. startAnthropicGateway({ modelId: "claude-sonnet-4-5", modelName:
   "Claude Sonnet 4.5", reply: "the corporate gateway answered",
   expectHeader: { name: "x-corp-token", value: "corp-secret-value" } }).
3. Add a custom endpoint: dialect "Anthropic", base URL = gateway.baseUrl,
   auth "Custom header", header name "X-Corp-Token", credential
   "corp-secret-value", extra headers {"X-Corp-Tenant":"applab"}.
4. "Test connection" → assert the model list contains "claude-sonnet-4-5" and
   the display name came back from the gateway.
5. Save, then apply environment changes from Settings -> Environment and wait
   for the reconnect (same non-optional reason as the OpenAI spec). Then select
   the model, send "ping", and assert the reply equals
   "the corporate gateway answered".
6. From gateway.requests(), take the last /messages entry and assert:
   - headers["x-corp-token"] === "corp-secret-value"  (the credential arrived)
   - headers["x-api-key"] === undefined               (no unwanted default header)
   - headers["authorization"] === undefined           (custom-header sends neither)
   - headers["x-corp-tenant"] === "applab"            (static headers ride along)
   - headers["anthropic-version"] is a non-empty string
7. Assert no recorded header value equals the literal "{env:CEP_..._API_KEY}" —
   this is the proof that substitution happened rather than leaking the
   reference to the wire.
8. Repeat step 4 against a second gateway started with exposeModelList: false;
   assert the probe still reports reachable and the UI invites manual model
   entry — this is the corporate case Iris needed the fallback probe for.
9. screenshot() and validate().
```

- [ ] **Step 2: Run the spec**

Run: `cd evals && OPENWORK_EVAL_E2E_TESTS=1 pnpm test:e2e -- custom-endpoint-anthropic-dialect`
Expected: PASS.

- [ ] **Step 3: Run everything**

```bash
cd apps/server && bun --conditions=development test
cd ../app && bun test --isolate tests/ && pnpm typecheck
cd ../../evals && pnpm test && OPENWORK_EVAL_E2E_TESTS=1 pnpm test:e2e -- custom-endpoint
```

Expected: all PASS. Report which lane the e2e specs ran in (Daytona or local), per `AGENTS.md`.

- [ ] **Step 4: Commit**

```bash
git add evals/specs/custom-endpoint-anthropic-dialect.e2e.test.ts
git commit -m "test(evals): prove an Anthropic-dialect custom endpoint end to end"
```

---

## Acceptance check before opening the PR

Walk the spec's acceptance criteria and confirm each has a passing assertion behind it:

1. Anthropic endpoint with custom header + static headers, tested, models discovered, selectable — Task 11 steps 3-6.
2. OpenAI-compatible endpoint with Bearer auth — Task 10.
3. Available in every workspace without re-adding — the entry lives in the engine-global layer; assert by creating a second workspace in Task 10 and re-reading `readAvailableModels()`.
4. `runtime-opencode-config.json` holds `{env:…}` and no credential — Task 10 step 10 and Task 11 step 7.
5. Edit changes in place; remove deletes entry and env key — Task 7 unit tests plus Task 10 step 11.
6. `allowCustomProviders: false` blocks it with the existing message — Task 9 step 1 routes through `assertProviderAllowedByDesktopPolicy`; add an assertion to Task 10 if the policy fixture is available in that lane, otherwise state plainly in the PR that this criterion is covered by the shared policy path and not separately proven.
7. Both eval specs pass and the lane is reported — Task 11 step 3.

Per `AGENTS.md`: open a ready-for-review PR, not a draft, once the proof is published. Report the commands run and their results.
