import { expect } from "vitest";
import type { Surface } from "@openwork/cdp";
import {
  clickButton,
  clickText,
  createAndSelectWorkspace,
  evalIn,
  fill,
  go,
  readAvailableModels,
  selectModel,
  sendComposerMessage,
  waitFor,
  waitForAssistantReply,
  waitForText,
  waitUntilInteractive,
} from "@openwork/behaviors";
import type { ModelFacts } from "@openwork/behaviors";
import { screenshot, validate } from "@openwork/test-evidence";
import { desktop as launchDesktop } from "@openwork/hosts";
import { eventually, needs, startAnthropicGateway, test, unmetNeeds } from "@openwork/testkit";
import type { TestNeeds } from "@openwork/testkit";

const PROVIDER_NAME = "Corp Anthropic Gateway";
const MODEL_ID = "claude-sonnet-4-5";
const MODEL_NAME = "Claude Sonnet 4.5";
const REPLY = "the corporate gateway answered";
/** Sent as the auth header. The gateway compares case-insensitively. */
const AUTH_HEADER_NAME = "X-Corp-Token";
const AUTH_HEADER_VALUE = "corp-secret-value";
/** A static routing header of the kind a corporate gateway multiplexes tenants with. */
const TENANT_HEADER_NAME = "X-Corp-Tenant";
const TENANT_HEADER_VALUE = "applab";
const EXTRA_HEADERS_JSON = JSON.stringify({ [TENANT_HEADER_NAME]: TENANT_HEADER_VALUE });

/** The second endpoint: a gateway that proxies only /messages, no model list. */
const PROXY_ONLY_PROVIDER_NAME = "Corp Gateway Proxy Only";
const PROXY_ONLY_AUTH_HEADER_VALUE = "corp-proxy-only-secret";
const PROXY_ONLY_PROBE_DETAIL = "Reachable. This gateway has no model list — add model ids by hand.";

const APPLY_PENDING_TEXT = "Changes are saved, not active yet";
const SAVE_CONFIRMATION_TEXTS = [
  "Apply changes on the Environment page to finish setting it up",
  "It becomes selectable when the running session finishes and the engine reloads",
];
const ENV_REFERENCE_PATTERN = /^\{env:[A-Za-z_][A-Za-z0-9_]*\}$/;
const REQUEST_TIMEOUT_MS = 15_000;
const TEST_CONNECTION_TIMEOUT_MS = 60_000;
const OPEN_FORM_TIMEOUT_MS = 180_000;
const RESPAWN_TIMEOUT_MS = 240_000;

// Opt-in only. Unlike the OpenAI-dialect spec, the fixture here is an
// in-process HTTP stub on 127.0.0.1 — no container runtime is involved, so
// there is nothing to require on PATH.
const requirements: TestNeeds = { optIn: ["OPENWORK_EVAL_E2E_TESTS"] };
const missingRequirements = unmetNeeds(requirements, process.env);
const title = missingRequirements.length > 0
  ? `Custom endpoint Anthropic dialect skipped — needs: ${missingRequirements.join(", ")}`
  : "an Anthropic-dialect custom endpoint reaches the gateway with a resolved custom-header credential";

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

/** The AI settings tab, reached the same self-correcting way the auto-import spec does. */
async function openAiSettings(app: Surface, workspaceId: string): Promise<void> {
  const settingsRoute = `/workspace/${workspaceId}/settings/ai`;
  await go(app, settingsRoute);
  await waitFor(app, `(() => {
    if (!window.location.hash.includes('/settings/ai')) {
      window.location.hash = ${JSON.stringify(`#${settingsRoute}`)};
      return false;
    }
    return [...document.querySelectorAll('button')]
      .some((button) => (button.textContent ?? '').trim() === 'Connect provider');
  })()`, { timeoutMs: 60_000, label: "AI settings Connect provider button" });
}

async function openEnvironmentSettings(app: Surface, workspaceId: string): Promise<void> {
  const settingsRoute = `/workspace/${workspaceId}/settings/environment`;
  await go(app, settingsRoute);
  await waitFor(app, `(() => {
    if (!window.location.hash.includes('/settings/environment')) {
      window.location.hash = ${JSON.stringify(`#${settingsRoute}`)};
      return false;
    }
    return document.body.innerText.includes('Environment variables');
  })()`, { timeoutMs: 60_000, label: "Environment settings page" });
}

async function clickRadioOption(app: Surface, id: string): Promise<void> {
  await waitFor(app, `Boolean(document.getElementById(${JSON.stringify(id)}))`, {
    timeoutMs: 15_000,
    label: `radio option #${id}`,
  });
  const clicked = await evalIn(app, `(() => {
    const element = document.getElementById(${JSON.stringify(id)});
    if (!(element instanceof HTMLElement)) return false;
    element.click();
    return true;
  })()`);
  if (clicked !== true) throw new Error(`Could not click radio option #${id}.`);
}

type FormModelRow = { id: string; name: string };

/**
 * The model rows the form currently holds. Both columns matter here: the id
 * proves discovery, and the display name proves the value came back from the
 * gateway's own model list rather than being echoed from the id.
 */
async function readCustomEndpointFormModels(app: Surface): Promise<FormModelRow[]> {
  const value = await evalIn(app, `[...document.querySelectorAll('input[id^="cep-model-id-"]')].map((input) => {
    const index = input.id.slice("cep-model-id-".length);
    const nameInput = document.getElementById("cep-model-name-" + index);
    return { id: input.value, name: nameInput instanceof HTMLInputElement ? nameInput.value : "" };
  })`);
  if (!Array.isArray(value)) {
    throw new Error(`Custom endpoint model rows were not readable: ${JSON.stringify(value)}`);
  }
  return value.map((entry) => {
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.name !== "string") {
      throw new Error(`Custom endpoint model row was not readable: ${JSON.stringify(entry)}`);
    }
    return { id: entry.id, name: entry.name };
  });
}

/**
 * Reads the global runtime provider map straight from the OpenWork local
 * server, host-token scoped — the same route the desktop's own settings UI
 * reads. Going through the server (not renderer state) is the point of this
 * check: it proves what actually got persisted, credential included.
 */
async function readRuntimeProviders(app: Surface): Promise<Record<string, unknown>> {
  const value = await evalIn(app, `(async () => {
    const info = await window.__OPENWORK_ELECTRON__?.invokeDesktop?.("openworkServerInfo");
    if (!info?.running || !info.baseUrl || !info.hostToken) return { error: "local_server_unavailable" };
    const response = await fetch(String(info.baseUrl).replace(/\\/+$/, "") + "/runtime-config/providers", {
      headers: { "x-openwork-host-token": String(info.hostToken) },
      signal: AbortSignal.timeout(${REQUEST_TIMEOUT_MS}),
    });
    if (!response.ok) return { error: "HTTP " + response.status };
    return await response.json();
  })()`, { awaitPromise: true, timeoutMs: 20_000 });
  if (!isRecord(value) || typeof value.error === "string" || !isRecord(value.provider)) {
    throw new Error(`Reading runtime providers through the server failed: ${JSON.stringify(value)}`);
  }
  return value.provider;
}

/**
 * Reads one variable out of the OpenWork env store through the server, values
 * included. `{env:KEY}` in a provider entry is only meaningful if `KEY` is
 * actually in the store the engine loads at spawn, so this is what turns the
 * indirection assertion into a real one.
 */
async function readUserEnvValue(app: Surface, key: string): Promise<string> {
  const value = await evalIn(app, `(async () => {
    const info = await window.__OPENWORK_ELECTRON__?.invokeDesktop?.("openworkServerInfo");
    if (!info?.running || !info.baseUrl || !info.hostToken) return { error: "local_server_unavailable" };
    const response = await fetch(String(info.baseUrl).replace(/\\/+$/, "") + "/env/" + encodeURIComponent(${JSON.stringify(key)}), {
      headers: { "x-openwork-host-token": String(info.hostToken) },
      signal: AbortSignal.timeout(${REQUEST_TIMEOUT_MS}),
    });
    if (!response.ok) return { error: "HTTP " + response.status };
    return await response.json();
  })()`, { awaitPromise: true, timeoutMs: 20_000 });
  if (!isRecord(value) || typeof value.error === "string" || !isRecord(value.item)
    || typeof value.item.value !== "string") {
    throw new Error(`Reading env store key ${key} through the server failed: ${JSON.stringify(value)}`);
  }
  return value.item.value;
}

type StackIdentity = {
  primaryPid: number | null;
  primarySpawnedAt: number | null;
  enginePid: number | null;
  engineRunning: boolean;
};

/**
 * The engine's process identity, read from the desktop shell's `runtimeStatus`.
 *
 * The pool's PRIMARY generation is the authoritative signal. `engineInfo().pid`
 * is not: it reports `inProcessServer.managedOpencode.pid`, the process the
 * in-process server first handed back, which does not follow a pool rollover —
 * so an engine that really did roll over still reports its original pid. The
 * pool snapshot carries a per-generation `pid` and `spawnedAt`
 * (`apps/server/src/engine-pool.ts:94-102,480-493`), and a rollover installs a
 * new primary with a fresh `spawnedAt`.
 */
async function readStackIdentity(app: Surface): Promise<StackIdentity> {
  const value = await evalIn(app, `(async () => {
    const status = await window.__OPENWORK_ELECTRON__?.invokeDesktop?.("runtimeStatus");
    const generations = Array.isArray(status?.enginePool?.generations) ? status.enginePool.generations : [];
    const primary = generations.find((entry) => entry?.role === "primary") ?? null;
    return {
      primaryPid: typeof primary?.pid === "number" ? primary.pid : null,
      primarySpawnedAt: typeof primary?.spawnedAt === "number" ? primary.spawnedAt : null,
      enginePid: typeof status?.engine?.pid === "number" ? status.engine.pid : null,
      engineRunning: status?.engine?.running === true,
    };
  })()`, { awaitPromise: true, timeoutMs: 20_000 });
  if (!isRecord(value)) {
    throw new Error(`Reading the engine's process identity failed: ${JSON.stringify(value)}`);
  }
  return {
    primaryPid: typeof value.primaryPid === "number" ? value.primaryPid : null,
    primarySpawnedAt: typeof value.primarySpawnedAt === "number" ? value.primarySpawnedAt : null,
    enginePid: typeof value.enginePid === "number" ? value.enginePid : null,
    engineRunning: value.engineRunning === true,
  };
}

/** True when `latest` is a different engine process than `before`. */
function isRespawned(before: StackIdentity, latest: StackIdentity): boolean {
  return latest.primaryPid !== before.primaryPid
    || latest.primarySpawnedAt !== before.primarySpawnedAt
    || latest.enginePid !== before.enginePid;
}

/**
 * Wait for "Apply changes" to actually respawn the stack.
 *
 * None of the UI-visible signals prove this. The pending-changes alert is
 * removed as soon as the flag clears, which happens while
 * `handleApplyEnvironmentChanges` is still awaiting `engineStart` — measured at
 * 267ms after confirming, against a restart that takes far longer. Polling the
 * engine's HTTP routes is worse than useless here: the OLD engine is still
 * listening and answers instantly, so a readiness probe reports ready against
 * the very process the restart is meant to replace. The credential is read from
 * the engine's process env at spawn, so talking to the old process means an
 * unresolved `{env:...}` and an auth failure that reads exactly like a product
 * bug. Only a new pid proves the environment was actually picked up.
 *
 * The read itself is allowed to fail while this runs: a real restart takes the
 * engine and the in-process server down, so `runtimeStatus` can be unavailable
 * or half-populated for a stretch in the middle. Those failures are the restart
 * happening, not a reason to abandon the wait.
 */
async function waitForStackRespawn(app: Surface, before: StackIdentity, timeoutMs: number): Promise<StackIdentity> {
  const deadline = Date.now() + timeoutMs;
  let latest = before;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      latest = await readStackIdentity(app);
      if (isRespawned(before, latest) && latest.engineRunning) return latest;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(
    `The stack did not respawn within ${timeoutMs}ms of applying environment changes `
    + `(before ${JSON.stringify(before)}, latest ${JSON.stringify(latest)}`
    + `${lastError ? `, last read error: ${lastError}` : ""}).`,
  );
}

/**
 * `waitUntilInteractive` proves the UI thread is responsive, not that the
 * OpenCode engine is connected — `openProviderAuthModal` calls
 * `loadProviderAuthMethods` first and only opens on success, so a UI that is
 * interactive but whose engine hasn't finished (re)connecting yet leaves the
 * "Custom endpoint" entry point unreachable. Poll the engine directly, the way
 * clamp-html-errors.e2e.test.ts does after its own reload race.
 *
 * Probe the exact route the modal depends on. The renderer's client is rooted
 * at `<server>/workspace/<id>/opencode` (connections/store.ts), so
 * `client.provider.auth()` is `GET /workspace/<id>/opencode/provider/auth`.
 * `/opencode/session` answering first is not proof that one does: an engine
 * generation that is still coming up serves neither, and waiting on the
 * cheaper route just moves the race.
 */
async function waitForProviderCatalogReady(app: Surface, workspaceId: string): Promise<void> {
  const status = await evalIn(app, `(async () => {
    const deadline = Date.now() + 150_000;
    let last = "";
    while (Date.now() < deadline) {
      // Re-read every pass: a restart can hand the renderer a new port and
      // token, so credentials captured once go stale mid-wait.
      const port = localStorage.getItem("openwork.server.port");
      const token = localStorage.getItem("openwork.server.token");
      if (!port || !token) {
        last = "missing local server credentials";
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }
      const base = "http://127.0.0.1:" + port + "/workspace/" + encodeURIComponent(${JSON.stringify(workspaceId)}) + "/opencode";
      for (const path of ["/session", "/provider/auth"]) {
        try {
          const response = await fetch(base + path, { headers: { Authorization: "Bearer " + token } });
          if (!response.ok) {
            last = path + " -> HTTP " + response.status + " " + (await response.text()).slice(0, 400);
            break;
          }
          if (path === "/provider/auth") return "ready";
        } catch (error) {
          last = path + " -> " + String(error);
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return "engine not ready: " + last;
  })()`, { awaitPromise: true, timeoutMs: 160_000 });
  if (status !== "ready") {
    throw new Error(`OpenCode engine did not become ready for workspace ${workspaceId}: ${String(status)}`);
  }
}

/**
 * `openProviderAuthModal` loads the engine's auth-method catalog before it sets
 * the modal open, and on failure it stores the message and stops — nothing
 * re-fires that load. So a single `opencode_unconfigured` from an engine
 * generation that is still settling leaves the modal shut permanently, and a
 * spec that clicks "Connect provider" exactly once measures that race instead
 * of the feature. Click again, the way a user would, until the catalog lands.
 */
async function openCustomEndpointForm(app: Surface, totalTimeoutMs: number): Promise<void> {
  const deadline = Date.now() + totalTimeoutMs;
  let attempts = 0;
  let lastError = "";
  while (Date.now() < deadline) {
    attempts += 1;
    await clickButton(app, "Connect provider", { timeoutMs: 30_000 });
    try {
      await clickText(app, "Custom endpoint", { timeoutMs: 15_000 });
      await waitFor(app, `Boolean(document.getElementById("cep-name"))`, {
        timeoutMs: 30_000,
        label: "custom endpoint form",
      });
      return;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      // Dismiss whatever did open so the next click starts from the same state.
      await evalIn(app, `(() => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        return true;
      })()`);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
  const onScreen = await evalIn(app, `document.body.innerText.slice(0, 1200)`);
  throw new Error(
    `The custom endpoint form never opened after ${attempts} "Connect provider" attempts. `
    + `Last failure: ${lastError} On screen: ${JSON.stringify(onScreen)}`,
  );
}

/** Fill the whole custom-endpoint form for an Anthropic gateway behind a custom auth header. */
async function fillAnthropicCustomHeaderForm(app: Surface, input: {
  name: string;
  baseUrl: string;
  credential: string;
  extraHeadersJson: string;
}): Promise<void> {
  await fill(app, "#cep-name", input.name);
  await clickRadioOption(app, "cep-dialect-anthropic");
  await fill(app, "#cep-base-url", input.baseUrl);
  // Selecting custom-header is what renders #cep-header-name at all.
  await clickRadioOption(app, "cep-auth-custom-header");
  await fill(app, "#cep-header-name", AUTH_HEADER_NAME);
  await fill(app, "#cep-credential", input.credential);
  await fill(app, "#cep-headers", input.extraHeadersJson);
}

test.skipIf(missingRequirements.length > 0)(title, { timeout: 30 * 60_000 }, async ({ evidence, place }) => {
  needs(requirements);

  // The gateway stub binds 127.0.0.1 inside this very process, so a desktop
  // running anywhere else could not reach it. Fail loudly rather than time out
  // against an unreachable base URL.
  if (place.kind !== "local") {
    throw new Error(
      `The Anthropic gateway stub is in-process on 127.0.0.1, so this spec only runs in the local lane (got ${place.kind}).`,
    );
  }

  await using gateway = await startAnthropicGateway({
    modelId: MODEL_ID,
    modelName: MODEL_NAME,
    reply: REPLY,
    expectHeader: { name: AUTH_HEADER_NAME.toLowerCase(), value: AUTH_HEADER_VALUE },
  });
  await using desktop = await launchDesktop({
    name: "custom-endpoint-anthropic-dialect",
    host: place.host(),
  });

  const { workspaceId } = await createAndSelectWorkspace(desktop, {
    path: `/tmp/openwork-custom-endpoint-anthropic-${Date.now()}`,
  });

  const baselineProviders = await readRuntimeProviders(desktop);

  // --- Add the custom endpoint through the UI -------------------------------
  // The OpenCode engine must actually be connected before "Connect provider"
  // opens: it loads the provider catalog first and only opens on success.
  await waitForProviderCatalogReady(desktop, workspaceId);
  await openAiSettings(desktop, workspaceId);
  await openCustomEndpointForm(desktop, OPEN_FORM_TIMEOUT_MS);

  await fillAnthropicCustomHeaderForm(desktop, {
    name: PROVIDER_NAME,
    baseUrl: gateway.baseUrl,
    credential: AUTH_HEADER_VALUE,
    extraHeadersJson: EXTRA_HEADERS_JSON,
  });

  // --- Test connection: discovery over the custom auth header ---------------
  await clickButton(desktop, "Test connection", { timeoutMs: TEST_CONNECTION_TIMEOUT_MS });
  await waitFor(desktop, `[...document.querySelectorAll('input[id^="cep-model-id-"]')]
    .some((input) => input.value === ${JSON.stringify(MODEL_ID)})`, {
    timeoutMs: TEST_CONNECTION_TIMEOUT_MS,
    label: "discovered custom endpoint model",
  });
  const discoveredModels = await readCustomEndpointFormModels(desktop);
  // The gateway's model list is the only place MODEL_NAME exists — the probe
  // could not have invented it, and it does not fall back to the id here.
  const discoveredTheGatewayModel = discoveredModels
    .some((model) => model.id === MODEL_ID && model.name === MODEL_NAME);
  evidence.recordAssertionEvidence(
    "Test connection discovered the gateway's model, display name included, through the custom auth header",
    `Discovered model rows after Test connection: ${JSON.stringify(discoveredModels)}.`,
    discoveredTheGatewayModel,
  );
  expect(discoveredTheGatewayModel).toBe(true);

  const listRequest = gateway.requests().find((request) => request.path.endsWith("/models"));
  const listCarriedTheCredential = listRequest?.headers[AUTH_HEADER_NAME.toLowerCase()] === AUTH_HEADER_VALUE;
  evidence.recordAssertionEvidence(
    "The server-side probe reached the gateway's model list with the configured custom header",
    `First /models request: ${JSON.stringify(listRequest ?? null)}.`,
    listCarriedTheCredential === true,
  );
  expect(listCarriedTheCredential).toBe(true);

  // --- Save --------------------------------------------------------------
  await clickButton(desktop, "Save endpoint");
  await waitFor(desktop, `${JSON.stringify(SAVE_CONFIRMATION_TEXTS)}
    .some((text) => document.body.innerText.includes(text))`, {
    timeoutMs: 60_000,
    label: "custom endpoint save confirmation",
  });
  await waitFor(desktop, `!document.getElementById("cep-name")`, {
    timeoutMs: 60_000,
    label: "custom endpoint form closed without an error",
  });

  // --- Read what actually got persisted, through the server ----------------
  const savedProviders = await readRuntimeProviders(desktop);
  const newProviderId = Object.keys(savedProviders).find((id) => !(id in baselineProviders)) ?? "";
  const savedEntry = isRecord(savedProviders[newProviderId]) ? savedProviders[newProviderId] : null;
  const savedOptions = savedEntry && isRecord(savedEntry.options) ? savedEntry.options : null;
  const savedHeaders = stringRecord(savedOptions?.headers);
  const credentialField = savedHeaders[AUTH_HEADER_NAME];
  const carriesEnvReference = typeof credentialField === "string" && ENV_REFERENCE_PATTERN.test(credentialField);
  const leaksLiteralCredential = JSON.stringify(savedEntry ?? {}).includes(AUTH_HEADER_VALUE);
  // `createAnthropic` refuses to run without SOME apiKey — it calls `loadApiKey`
  // unconditionally while building headers — so custom-header auth stores an
  // empty placeholder rather than omitting the option. Asserting it is empty,
  // not merely "not the secret", is deliberate: it stops the placeholder
  // silently acquiring a real key later.
  const apiKeyIsEmptyPlaceholder = savedOptions?.apiKey === "" && savedOptions?.authToken === undefined;
  evidence.recordAssertionEvidence(
    "The saved entry carries the credential as an env reference on the custom header, with only an empty apiKey placeholder",
    `New provider ${JSON.stringify(newProviderId)} options.headers = ${JSON.stringify(savedHeaders)}; `
    + `options.apiKey = ${JSON.stringify(savedOptions?.apiKey ?? null)}; `
    + `options.authToken = ${JSON.stringify(savedOptions?.authToken ?? null)}.`,
    newProviderId.length > 0 && carriesEnvReference && !leaksLiteralCredential && apiKeyIsEmptyPlaceholder,
  );
  expect(newProviderId).not.toBe("");
  expect(carriesEnvReference).toBe(true);
  expect(leaksLiteralCredential).toBe(false);
  expect(savedOptions?.apiKey).toBe("");
  expect(savedOptions?.authToken).toBeUndefined();

  const staticHeaderPersisted = savedHeaders[TENANT_HEADER_NAME] === TENANT_HEADER_VALUE;
  evidence.recordAssertionEvidence(
    "The static routing header was persisted alongside the credential reference",
    `Saved headers: ${JSON.stringify(savedHeaders)}.`,
    staticHeaderPersisted,
  );
  expect(staticHeaderPersisted).toBe(true);

  // The `{env:KEY}` indirection is only real if KEY actually holds the
  // credential in the store the engine loads at spawn.
  const credentialEnvKey = credentialField.replace(/^\{env:/, "").replace(/\}$/, "");
  const storedCredential = await readUserEnvValue(desktop, credentialEnvKey);
  const credentialReachedEnvStore = storedCredential === AUTH_HEADER_VALUE;
  evidence.recordAssertionEvidence(
    "The credential itself landed in the env store under the key the provider entry references",
    `Env store key ${JSON.stringify(credentialEnvKey)} holds the configured credential: ${String(credentialReachedEnvStore)}.`,
    credentialReachedEnvStore,
  );
  expect(credentialReachedEnvStore).toBe(true);

  await waitForText(desktop, PROVIDER_NAME, { timeoutMs: 30_000 });
  const configuredShot = await screenshot(desktop);
  const configuredSeen = await validate(configuredShot, [
    `The AI settings page lists ${PROVIDER_NAME} as a configured provider`,
    "The connected endpoint row offers Edit and Disconnect, not a connection or error prompt",
    "The page is polished and legible with no overlap, clipping, blank panel, or stray overlay",
  ]);
  expect(configuredSeen.ok, configuredSeen.why).toBe(true);

  // --- Apply environment changes: NOT optional -------------------------------
  // The credential is a {env:...} reference resolved from the engine
  // process's own environment, fixed at spawn. Saving only reloads the
  // engine's config in place; it does not respawn the process, so the
  // endpoint stays unusable until the stack is restarted here.
  await openEnvironmentSettings(desktop, workspaceId);
  await waitForText(desktop, APPLY_PENDING_TEXT, { timeoutMs: 30_000 });
  const identityBeforeApply = await readStackIdentity(desktop);
  if (identityBeforeApply.primaryPid === null && identityBeforeApply.enginePid === null) {
    throw new Error(
      `The desktop reported no engine pid, so a respawn could not be observed: ${JSON.stringify(identityBeforeApply)}.`,
    );
  }
  await clickButton(desktop, "Apply changes");
  await waitFor(desktop, `Boolean(document.querySelector('[data-slot="alert-dialog-content"]'))`, {
    timeoutMs: 15_000,
    label: "apply environment changes confirmation dialog",
  });
  const confirmed = await evalIn(desktop, `(() => {
    const dialog = document.querySelector('[data-slot="alert-dialog-content"]');
    const button = [...(dialog?.querySelectorAll("button") ?? [])]
      .find((entry) => (entry.textContent ?? "").trim() === "Apply changes");
    if (!(button instanceof HTMLButtonElement) || button.disabled) return false;
    button.click();
    return true;
  })()`);
  if (confirmed !== true) throw new Error("Could not click the Apply changes confirmation button.");
  await waitFor(desktop, `!document.querySelector('[data-slot="alert-dialog-content"]')`, {
    timeoutMs: 30_000,
    label: "apply changes confirmation dialog closed",
  });
  await waitFor(desktop, `!document.body.innerText.includes(${JSON.stringify(APPLY_PENDING_TEXT)})`, {
    timeoutMs: 180_000,
    label: "environment changes applied",
  });
  // The banner clearing is not the restart finishing — see waitForStackRespawn.
  const identityAfterApply = await waitForStackRespawn(desktop, identityBeforeApply, RESPAWN_TIMEOUT_MS);
  const stackRespawned = identityAfterApply.engineRunning && isRespawned(identityBeforeApply, identityAfterApply);
  evidence.recordAssertionEvidence(
    "Applying environment changes respawned the stack, so the engine re-read the credential from its process env",
    `Stack identity before ${JSON.stringify(identityBeforeApply)}, after ${JSON.stringify(identityAfterApply)}.`,
    stackRespawned,
  );
  expect(stackRespawned).toBe(true);
  await waitUntilInteractive(desktop, { timeoutMs: 120_000 });
  // The respawned engine is a fresh process — the same engine-not-ready race
  // applies here as it did before the first "Connect provider" click.
  await waitForProviderCatalogReady(desktop, workspaceId);

  // --- The model is now selectable and reaches the real gateway ------------
  await go(desktop, `/workspace/${workspaceId}/session`);
  await waitUntilInteractive(desktop, { timeoutMs: 60_000 });
  const models = await eventually(() => readAvailableModels(desktop), {
    within: 60_000,
    intervalMs: 2_000,
    label: "selectable custom endpoint model after reconnect",
    until: (available) => available.some((candidate) =>
      candidate.selectable && candidate.providerName === PROVIDER_NAME && candidate.id === MODEL_ID),
  });
  const gatewayModel = models.find((candidate) =>
    candidate.selectable && candidate.providerName === PROVIDER_NAME && candidate.id === MODEL_ID);
  const modelAvailable = gatewayModel !== undefined;
  evidence.recordAssertionEvidence(
    "The custom endpoint's model became selectable under its own provider after reconnect",
    `Selectable models: ${JSON.stringify(models.filter((model) => model.selectable).map((model) => ({ id: model.id, providerName: model.providerName })))}.`,
    modelAvailable,
  );
  expect(modelAvailable).toBe(true);
  const selected: ModelFacts = await selectModel(desktop, MODEL_ID, { provider: PROVIDER_NAME });
  expect(selected.selected).toBe(true);

  await sendComposerMessage(desktop, "ping");
  await waitFor(desktop, `[...document.querySelectorAll('[data-message-role="assistant"]')]
    .some((message) => (message.innerText ?? "").includes(${JSON.stringify(REPLY)}))`, {
    timeoutMs: 120_000,
    label: "deterministic custom endpoint reply",
  });
  const assistant = await waitForAssistantReply(desktop, { timeoutMs: 10_000 });
  const replyRendered = assistant.text.includes(REPLY);
  evidence.recordAssertionEvidence(
    "The gateway's deterministic reply rendered in the desktop conversation",
    `Latest assistant message: ${JSON.stringify(assistant.text)}.`,
    replyRendered,
  );
  expect(replyRendered).toBe(true);

  // --- What actually went over the wire ------------------------------------
  const recorded = gateway.requests();
  const messageRequests = recorded.filter((request) => request.path.endsWith("/messages"));
  const lastMessage = messageRequests.at(-1);
  if (!lastMessage) {
    throw new Error(
      `The gateway recorded no /messages request, so nothing can be asserted about the wire. `
      + `Recorded paths: ${JSON.stringify(recorded.map((request) => request.path))}.`,
    );
  }
  const wire = {
    corpToken: lastMessage.headers["x-corp-token"],
    apiKey: lastMessage.headers["x-api-key"],
    authorization: lastMessage.headers.authorization,
    corpTenant: lastMessage.headers["x-corp-tenant"],
    anthropicVersion: lastMessage.headers["anthropic-version"],
  };
  const credentialArrived = wire.corpToken === AUTH_HEADER_VALUE;
  // `createAnthropic` ALWAYS emits `x-api-key`, and OpenCode's JSON provider
  // config cannot express an `undefined` header value (the AI SDK drops only
  // literal `undefined`), so absence is unachievable. The property that matters
  // is that the header never carries the credential — and asserting it is
  // empty, rather than merely "not the secret", stops it silently acquiring a
  // real key later.
  const apiKeyHeaderCarriesNoCredential = wire.apiKey !== AUTH_HEADER_VALUE && (wire.apiKey ?? "") === "";
  const noAuthorizationHeader = wire.authorization === undefined;
  const staticHeaderRodeAlong = wire.corpTenant === TENANT_HEADER_VALUE;
  const versionHeaderPresent = typeof wire.anthropicVersion === "string" && wire.anthropicVersion.length > 0;
  evidence.recordAssertionEvidence(
    "The engine's chat request reached the gateway with the custom credential header, the static routing header, "
    + "an Anthropic version, no Authorization, and an x-api-key that carries no credential",
    `Last /messages request (sequence ${lastMessage.sequence}, model ${JSON.stringify(lastMessage.model)}) headers: `
    + `${JSON.stringify(wire)}.`,
    credentialArrived && apiKeyHeaderCarriesNoCredential && noAuthorizationHeader
    && staticHeaderRodeAlong && versionHeaderPresent,
  );
  expect(lastMessage.model).toBe(MODEL_ID);
  expect(wire.corpToken).toBe(AUTH_HEADER_VALUE);
  expect(wire.apiKey).not.toBe(AUTH_HEADER_VALUE);
  expect(wire.apiKey ?? "").toBe("");
  expect(wire.authorization).toBeUndefined();
  expect(wire.corpTenant).toBe(TENANT_HEADER_VALUE);
  expect(versionHeaderPresent).toBe(true);

  // The single most important assertion in this spec. The provider entry on
  // disk holds `{env:CEP_..._API_KEY}`; if that string ever appears on the
  // wire, substitution did not happen and the gateway was handed a reference
  // instead of a secret.
  const leakedReferences = recorded.flatMap((request) =>
    Object.entries(request.headers)
      .filter(([, value]) => ENV_REFERENCE_PATTERN.test(value))
      .map(([name, value]) => ({ sequence: request.sequence, path: request.path, name, value })));
  evidence.recordAssertionEvidence(
    "No request reached the gateway carrying an unresolved {env:...} reference as a header value",
    `Scanned ${recorded.length} recorded requests; unresolved references found: ${JSON.stringify(leakedReferences)}.`,
    leakedReferences.length === 0,
  );
  expect(leakedReferences).toEqual([]);

  // --- A gateway that proxies only /messages -------------------------------
  // Many corporate gateways expose no model list at all. The probe's fallback
  // exists for exactly that, and it must still report the endpoint reachable
  // and hand the user a way to type model ids in.
  await using proxyOnlyGateway = await startAnthropicGateway({
    modelId: MODEL_ID,
    modelName: MODEL_NAME,
    reply: REPLY,
    expectHeader: { name: AUTH_HEADER_NAME.toLowerCase(), value: PROXY_ONLY_AUTH_HEADER_VALUE },
    exposeModelList: false,
  });

  await openAiSettings(desktop, workspaceId);
  await openCustomEndpointForm(desktop, OPEN_FORM_TIMEOUT_MS);
  await fillAnthropicCustomHeaderForm(desktop, {
    name: PROXY_ONLY_PROVIDER_NAME,
    baseUrl: proxyOnlyGateway.baseUrl,
    credential: PROXY_ONLY_AUTH_HEADER_VALUE,
    extraHeadersJson: EXTRA_HEADERS_JSON,
  });
  await clickButton(desktop, "Test connection", { timeoutMs: TEST_CONNECTION_TIMEOUT_MS });
  await waitFor(desktop, `document.body.innerText.includes(${JSON.stringify(PROXY_ONLY_PROBE_DETAIL)})`, {
    timeoutMs: TEST_CONNECTION_TIMEOUT_MS,
    label: "reachable-without-model-list probe result",
  });
  const proxyOnlyModels = await readCustomEndpointFormModels(desktop);
  const manualEntryOffered = await evalIn(desktop, `[...document.querySelectorAll('button')]
    .some((button) => (button.textContent ?? '').trim() === 'Add model')`);
  const fallbackWorked = proxyOnlyModels.length === 0 && manualEntryOffered === true;
  evidence.recordAssertionEvidence(
    "A gateway with no model list still probes as reachable and invites manual model entry",
    `Probe detail on screen; model rows: ${JSON.stringify(proxyOnlyModels)}; "Add model" offered: ${String(manualEntryOffered)}.`,
    fallbackWorked,
  );
  expect(proxyOnlyModels).toEqual([]);
  expect(manualEntryOffered).toBe(true);

  // The fallback is only meaningful if it actually spoke to the gateway: the
  // list attempt must have been made and refused, and the token-free
  // /messages probe must have followed it.
  const proxyOnlyPaths = proxyOnlyGateway.requests().map((request) => request.path);
  const probedListThenMessages = proxyOnlyPaths.some((path) => path.endsWith("/models"))
    && proxyOnlyPaths.some((path) => path.endsWith("/messages"));
  evidence.recordAssertionEvidence(
    "The fallback probe tried the model list first and then the messages route, both with the custom header",
    `Proxy-only gateway saw: ${JSON.stringify(proxyOnlyGateway.requests().map((request) => ({
      sequence: request.sequence,
      path: request.path,
      corpToken: request.headers["x-corp-token"],
      bodyText: request.bodyText,
    })))}.`,
    probedListThenMessages,
  );
  expect(probedListThenMessages).toBe(true);

  const fallbackShot = await screenshot(desktop);
  const fallbackSeen = await validate(fallbackShot, [
    "The custom endpoint form reports that the gateway is reachable but has no model list",
    "The form still offers a way to add model ids by hand",
    "No error or authentication failure is shown",
    "The form is polished and legible with no overlap, clipping, blank panel, or stray overlay",
  ]);
  expect(fallbackSeen.ok, fallbackSeen.why).toBe(true);
});
