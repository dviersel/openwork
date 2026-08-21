# Custom model endpoints

- **Date:** 2026-08-21
- **Status:** Approved design, not yet implemented
- **Scope:** OpenWork desktop app + `openwork-server`

## Problem

OpenWork can only reach models through providers it already knows: the
models.dev catalog (API key or OAuth, via the connect-provider modal), the
hard-coded Ollama card, and cloud-managed providers imported from Den
(`lpr_*`). A user whose organization mandates a corporate LLM gateway — an
Anthropic- or OpenAI-shaped proxy on a private host, often with a
non-standard auth header and extra routing headers — has no supported way to
use OpenWork at all.

Everything needed to *serve* such an endpoint already exists in the runtime
config plumbing. What is missing is a way for a person to describe one.

## Goals

1. A user can add, test, edit, and remove a custom model endpoint from the app.
2. The endpoint applies to every workspace, not one.
3. Anthropic-native (`POST {base}/messages`) and OpenAI-compatible
   (`POST {base}/chat/completions`) gateways are both supported.
4. Three auth placements: `x-api-key`, `Authorization: Bearer`, and a named
   custom header — plus arbitrary static headers alongside any of them.
5. The credential is never written into a config file on disk.
6. Organization desktop policy continues to govern custom providers.

## Non-goals

- Refactoring the Ollama card onto the new builder. The overlap is one small
  function; the diff is not worth the regression risk.
- Den/org-side custom endpoints. Org admins already have LLM provider
  connections that sync to desktop.
- OAuth-authenticated gateways. Static credentials only.
- Per-workspace overrides of a custom endpoint.

## Background: how OpenWork reaches a model today

Verified against the tree at `23ebf069c`.

**Providers are OpenCode config entries.** `openwork-server` maintains a
runtime OpenCode config in SQLite, renders it to
`runtime-opencode-config.json`, and passes that path to the engine as
`OPENCODE_CONFIG` (`apps/server/src/openwork-runtime-config.ts`). The engine
re-reads the file on every instance rebuild. A provider entry looks like
`{ npm, name, options: { baseURL, apiKey, headers }, models: { … } }`.

**There are two config layers.** `readEffectiveRuntimeOpencodeConfig` merges an
engine-global layer (`ENGINE_GLOBAL_RUNTIME_CONFIG_ID`) under the per-workspace
layer (`apps/server/src/runtime-opencode-config-store.ts:199`). Per-workspace
writes go through `PATCH /workspace/:id/config` (client scope); global writes
go through `PATCH /runtime-config/providers` (host-token scope,
`apps/server/src/server.ts:2597`). Both use `mergeRuntimeProviderUpdate`, where
a record upserts a provider and an explicit `null` deletes it.

**The app can reach host-token routes.** `createOpenworkServerClient` carries
both tokens and sends `X-OpenWork-Host-Token` on every request
(`apps/app/src/app/lib/openwork-server.ts:1274`). The host token is only
available for loopback servers (`openwork-server-store.ts:179`).

**Custom providers must declare models.** `provider-list-query.ts:69` drops any
provider with `source === "custom"` that has no `models` map, so an entry
without models never appears in the picker.

**The Anthropic engine plugins do not key off provider id.**
`openwork-anthropic-adaptive-thinking.ts` matches the *model* id against
`claude-[a-z]+-(\d+)`; `openwork-anthropic-tool-schema.ts` sniffs the
`anthropic-version` request header. A custom Anthropic-dialect provider
serving canonically-named Claude models inherits both fixes with no change.

**Cloud imports own a key prefix.** `isCloudManagedProviderKey` treats `lpr_*`
and `openwork` as system-owned, and `sweepOrphanCloudProvidersFromConfig`
deletes anything matching `/^lpr_/i`. Ownership by key prefix is the
established pattern, and any new prefix must not collide with it.

**Env reaches the engine by inheritance, not by store lookup.** The user env
store (`apps/server/src/env-file.ts`) is injected by the desktop shell into
every spawned child, so the engine inherits it via `...process.env` in
`managed-opencode.ts:155`. The headless lane does not do this: `engineEnv` in
`cli.ts:78` is a fixed handful of variables. `syncManagedProviderAuth` exists
to bridge that gap for cloud providers, and it can only deliver the
`{ type: "api", key }` shape.

## Reference: how Iris solves the same problem

Iris models a gateway as a DB-backed connection with `kind:
'anthropic-compatible'`, a `baseUrl`, an `authScheme` of `x-api-key` |
`bearer` | `custom-header`, an optional `authHeaderName`, a free-form
`customHeaders` map, and an encrypted credential
(`src/lib/llm/config-queries.ts`). `buildModel` in `src/lib/providers/factory.ts`
turns that into `createAnthropic({ apiKey | authToken, baseURL, headers })`.

Two details are worth copying outright:

- `probeProvider` (`src/lib/llm/model-list-fetch.ts`) tries `GET {base}/models`
  and, when that fails, falls back to `POST {base}/messages` with an empty
  body. Anthropic rejects it with 400 *before* inference, so reachability and
  auth are proven without spending tokens. 401/403 means auth, 404 means the
  base URL is wrong — usually a missing or extra `/v1`.
- `IRIS_MODEL_SONNET` exists because gateways rename models. Any design that
  assumes the gateway's model ids are canonical Anthropic ids is wrong.

One Iris detail does **not** carry over: its `custom-header` mode feeds
`createAnthropic` a placeholder `apiKey` and installs a `fetch` wrapper that
strips the SDK's default header. OpenWork configures the engine declaratively
and cannot inject a `fetch`, so custom-header mode instead sets `apiKey: ""`
and lets the explicit header override the SDK's own — see the mapping table
below and its note on why `authToken` is not used at all.

## Design

### 1. Data model

A custom endpoint is an OpenCode provider entry in the **engine-global**
runtime provider map, under the reserved key prefix `cep_`. The provider map
is the only source of truth: the UI lists, edits, and removes by reading it
back. `RuntimeOpencodeConfig` is a fixed-shape record — `mcp`, `provider`,
`plugin`, `disabled_providers` (`runtime-opencode-config-store.ts:29`) — so
there is nowhere to store ownership metadata even if we wanted a registry.

`cep_` is chosen to be terse, greppable, symmetric with `lpr_`, and free of
collisions with models.dev provider ids.

The provider id is `cep_` plus a slug derived from the display name
(lowercased, non-alphanumerics collapsed to `_`), de-duplicated against the
existing map with a numeric suffix. The id is immutable once created; renaming
the display name does not move the key.

Example, Anthropic dialect with Bearer auth and one static routing header:

```jsonc
"cep_corp_claude": {
  "npm": "@ai-sdk/anthropic",
  "name": "Corp Claude",
  "options": {
    "baseURL": "https://gw.corp.example/anthropic/v1",
    "apiKey": "",
    "headers": {
      "X-Corp-Tenant": "applab",
      "Authorization": "Bearer {env:CEP_CORP_CLAUDE_API_KEY}"
    }
  },
  "models": {
    "claude-sonnet-4-5": {
      "name": "Claude Sonnet 4.5",
      "reasoning": true,
      "tool_call": true,
      "attachment": true,
      "limit": { "context": 200000, "output": 64000 },
      "cost": { "input": 3, "output": 15 }
    }
  }
}
```

### 2. The config builder

`apps/app/src/react-app/domains/connections/provider-auth/custom-endpoint-config.ts`
— pure, no React, no I/O. This module carries the unit tests.

```ts
type CustomEndpointDialect = "anthropic" | "openai";
type CustomEndpointAuthScheme = "x-api-key" | "bearer" | "custom-header";

type CustomEndpointDraft = {
  providerId: string;          // "cep_corp_claude", immutable after create
  name: string;                // display name
  dialect: CustomEndpointDialect;
  baseUrl: string;
  authScheme: CustomEndpointAuthScheme;
  authHeaderName: string | null;  // required iff authScheme === "custom-header"
  credentialEnvKey: string;       // e.g. "CEP_CORP_CLAUDE_API_KEY"
  headers: Record<string, string>;
  models: Array<{ id: string; wireId: string | null; name: string }>;
};
```

Exports:

- `buildCustomEndpointConfig(draft): ProviderConfig`
- `parseCustomEndpointConfig(providerId, entry): CustomEndpointDraft | null`
- `isCustomEndpointProviderKey(id): boolean` — `/^cep_/i`
- `deriveCustomEndpointIds(name, taken): { providerId, credentialEnvKey }`

Mapping rules:

| dialect | `npm` |
|---|---|
| `anthropic` | `@ai-sdk/anthropic` |
| `openai` | `@ai-sdk/openai-compatible` |

| auth scheme | Anthropic dialect | OpenAI dialect |
|---|---|---|
| `x-api-key` | `options.apiKey` | not offered |
| `bearer` | `options.apiKey: ""` plus an explicit `Authorization: Bearer {env:...}` header | `options.apiKey` (Bearer is native) |
| `custom-header` | `options.apiKey: ""` plus `options.headers[name]` | same |

`x-api-key` is offered only for the Anthropic dialect. For the OpenAI family
that header carries no meaning — `@ai-sdk/openai-compatible` sends `apiKey` as
a Bearer token — so the scheme selector is filtered by dialect rather than
silently doing something other than what its label says. A user whose
OpenAI-shaped gateway genuinely wants `x-api-key` selects `custom-header` and
names it.

`@ai-sdk/anthropic` resolves to v2.0.56 in this engine, which accepts
`baseURL`, `apiKey`, and `headers` but has no `authToken` option — that exists
only in the v3 line this design originally assumed. `loadApiKey` throws when
both `apiKey` and `ANTHROPIC_API_KEY` are absent, so bearer and custom-header
modes set `apiKey: ""` as a harmless placeholder and carry the real credential
in an explicit header instead. Commit `237885d21` replaced an earlier
`authToken`-based implementation with this one after runtime evidence (the
engine failing with "Anthropic API key is missing") proved the v3 shape
unavailable at the resolved version.

Static headers merge into `options.headers` *underneath* the auth header, so a
user cannot accidentally shadow their own credential with a stale static entry.

Each draft model's `id` becomes the key in the `models` map — that is the id
shown in the picker. Entries are seeded from the models.dev catalog when that
id matches a known model, and fall back to `{ name }`. `wireId`, when set,
becomes the entry's `id` field, which is the id intended to reach the gateway.

`parseCustomEndpointConfig` is the inverse and must round-trip: `parse(build(d))`
equals `d` for every valid draft. This is what makes edit work without a
second store, and it is a unit test.

### 3. Secrets

The credential goes to the user env store via `client.upsertUserEnv`, under
`credentialEnvKey`. The provider entry references it as `{env:KEY}`, which
OpenCode substitutes when reading the config. Nothing secret is written to
`runtime-opencode-config.json`.

`credentialEnvKey` defaults to `CEP_<SLUG>_API_KEY` and is editable, so a user
can point at a variable they already set. It must satisfy
`isValidEnvKey` and must not start with `OPENWORK_` or `OPENCODE_`, which
`env-file.ts` reserves and strips on read.

Because env only reaches the engine at spawn, a newly written credential needs
a stack respawn, not a config reload. `client.reloadEngine()` rebuilds the
engine *instance* and re-reads `OPENCODE_CONFIG`, but the process — and
therefore `process.env`, and therefore every `{env:…}` substitution — is fixed
at spawn. The path that actually applies a new variable is
`handleApplyEnvironmentChanges` (`settings-route.tsx:2063`), which respawns the
local stack via `engineStart(...)` and reconnects.

Saving therefore marks env changes pending through
`EnvironmentVariableProvider` and points the user at the existing "Apply
changes" affordance, exactly as a hand-added variable already behaves. Saving
never triggers the respawn itself: it is desktop-only and it refuses while
sessions are running, and killing a run to add a provider would be worse than
waiting. This is an inherent cost of keeping the credential out of the config
file, not an oversight.

The entry does **not** declare `env: [...]`. Declaring it would make
`syncManagedProviderAuth` deliver the credential to the engine's auth API as
`{ type: "api", key }`, which OpenCode maps to `x-api-key` — correct for one of
our three auth schemes and actively wrong for the other two, where it would put
an unwanted `x-api-key` header on every request to a gateway that may reject
it. `{env:…}` substitution is the single uniform path.

### 4. Engine environment (supporting fix)

For `{env:…}` to resolve in every lane, the engine process must actually have
the variable. Desktop already does this by inheritance. The headless lane does
not.

`cli.ts` and `embedded.ts` merge the env store's non-reserved values into
`engineEnv` before spawning the engine. `env-file.ts` already strips reserved
keys on read for injection, so this is a small, consistent change — it makes
the headless lane behave the way desktop already does, rather than introducing
a new capability.

Without it, Bearer and custom-header endpoints would silently fail under
`pnpm dev:headless-web`.

### 5. Test connection

Server-side. A corporate gateway will not send CORS headers and the app has no
bare-fetch escape hatch, so a renderer-side probe cannot work. The Ollama card
gets away with a direct fetch only because it targets localhost.

- `apps/server/src/custom-endpoint-probe.ts` — pure, injectable `fetch`.
- `POST /provider-endpoint/probe` (host-token) in `server.ts`, taking
  `{ dialect, baseUrl, authScheme, authHeaderName, credential, headers }` and
  returning `{ ok, detail, models: Array<{ id, name? }> }`.

Behavior, ported from Iris:

1. `GET {base}/models` with dialect-appropriate headers (`anthropic-version:
   2023-06-01` for the Anthropic dialect). On 2xx, return the parsed ids.
2. Anthropic dialect only, on any failure: `POST {base}/messages` with body
   `{}`. 200 or 400 means reachable and authorized — Anthropic rejects a
   malformed body before inference, so this costs no tokens. Report that the
   gateway has no model-list endpoint and ids must be entered manually.
3. 401/403 reports an auth failure. 404 reports a wrong base URL and names the
   likely cause: a missing or extra `/v1` segment. Anything else surfaces the
   status verbatim.

The credential is sent to the local server over loopback and is never logged.

### 6. UI

**Entry point.** A "Custom endpoint" row pinned below the provider list in
`provider-auth-modal.tsx`, opening a new `custom` view alongside the existing
`"list" | "method" | "api" | "oauth-code" | "oauth-auto" | "openwork-subscribe"`
views (`provider-auth-modal.tsx:91`).

**Form fields.** Display name; dialect; base URL (with dialect-specific help
text naming the endpoint the base is joined with, which is where users get it
wrong); auth scheme; header name when the scheme is `custom-header`;
credential; static headers; model table.

**Model table.** Populated by the probe, editable by hand. Each row is a
display id, an optional wire id, and a name. At least one model is required to
save, because a model-less custom provider is filtered out of the picker.

**Management.** `Settings → AI` grows an Edit action on rows whose id matches
`isCustomEndpointProviderKey`. The existing `source: "custom"` badge already
labels them; Disconnect already exists and is rewired to the removal path
below.

### 7. Lifecycle and policy

- **Create/edit** — one `PATCH /runtime-config/providers` upsert with the built
  entry, preceded by `upsertUserEnv` for the credential.
- **Remove** — the same route with `{ [providerId]: null }`, then
  `deleteUserEnv(credentialEnvKey)`.
- **Reload** — the PATCH route already reloads or defers the engine and
  reports which; the UI surfaces the deferral rather than claiming success.
- **Policy** — creation routes through the existing
  `assertProviderAllowedByDesktopPolicy` in `store.ts:918`, so
  `allowCustomProviders: false` blocks custom endpoints with the existing
  `providers.custom_providers_disabled` message. No new policy surface.
- **Remote servers** — global writes need the host token, which the app holds
  only for loopback servers. Against a remote OpenWork server the entry point
  is hidden rather than shown and failing.

## Resolved: model wire ids

**Does the engine honor a model entry's `id` as the upstream id?** Yes.

Spike run 2026-08-21: a provider entry was installed via
`PATCH /runtime-config/providers` with a mismatched pair —
`"models": { "display-id": { "id": "wire-id", "name": "Spike Model" } }` —
pointed at a throwaway Anthropic-dialect stub gateway
(`evals/packages/testkit/src/anthropic-gateway.ts`). A session was created and
a message sent through the engine's `/opencode/*` proxy selecting
`providerID: "cep_spike"`, `modelID: "display-id"`. The stub recorded exactly
one `POST /v1/messages` request, whose JSON body's `model` field was
`"wire-id"` — the map key never reached the gateway.

Branch taken: the engine honors `id`. `wireId` stays in Task 3 exactly as
this spec describes: `CustomEndpointModelDraft` keeps the upstream-id field,
the form in Task 8 keeps the "Upstream id" column, and no canonical-name
warning is needed.

## Files

**Server**
- `apps/server/src/custom-endpoint-probe.ts` (new) + test
- `apps/server/src/server.ts` — add `POST /provider-endpoint/probe`
- `apps/server/src/cli.ts`, `apps/server/src/embedded.ts` — merge env store into `engineEnv`

**App**
- `apps/app/src/app/lib/openwork-server.ts` — `listGlobalProviders`, `patchGlobalProviders`, `probeProviderEndpoint`
- `apps/app/src/react-app/domains/connections/provider-auth/custom-endpoint-config.ts` (new) + test
- `apps/app/src/react-app/domains/connections/provider-auth/store.ts` — save/remove/probe actions
- `apps/app/src/react-app/domains/connections/provider-auth/provider-auth-modal.tsx` — `custom` view
- `apps/app/src/react-app/domains/settings/pages/ai-view.tsx` — Edit action for `cep_*`
- `apps/app/src/i18n/**` — strings

**Evals**
- `evals/packages/testkit/src/anthropic-stub.ts` (new) — in-process Anthropic-dialect gateway
- `evals/specs/custom-endpoint-openai-dialect.e2e.test.ts` (new)
- `evals/specs/custom-endpoint-anthropic-dialect.e2e.test.ts` (new)

## Proof

Per `AGENTS.md`, runtime-observable behavior is proven by `evals/specs/**`.

**OpenAI dialect** — reuses the existing `liteLlm` fixture
(`evals/packages/testkit/src/litellm.ts`: Bearer master key, real
`GET /v1/models`, deterministic reply, upstream request capture). Add an
endpoint through the UI, probe discovers the model, select it, send a message,
assert the reply text, and assert the captured upstream request carried
`Authorization: Bearer`.

**Anthropic dialect** — needs a new in-process stub, since nothing in the repo
speaks that dialect. It serves `GET /v1/models` and `POST /v1/messages` and
records request headers. Proves: the custom header arrives with the right
value, `x-api-key` is absent, and the credential resolved from `{env:…}`
rather than reaching the wire as a literal `{env:…}` string.

**Unit** — builder/parse round-trip across all five valid dialect × auth-scheme
combinations; probe status classification (2xx, 400-as-reachable, 401, 403,
404, network error); env key validation rejecting reserved prefixes.

## Acceptance criteria

1. A user can add an Anthropic-dialect endpoint with a custom auth header and
   static headers, test it, see discovered models, and select one in the picker.
2. The same for an OpenAI-compatible endpoint with Bearer auth.
3. The endpoint is available in every workspace without being re-added.
4. `runtime-opencode-config.json` contains `{env:…}` and no credential.
5. Editing changes the entry in place; removing deletes both the entry and its
   env key.
6. With `allowCustomProviders: false`, the entry point is unavailable and the
   existing policy message is shown.
7. Both eval specs pass, and the lane they ran in is reported.
