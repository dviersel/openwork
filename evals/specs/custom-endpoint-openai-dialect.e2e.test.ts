import { expect } from "vitest";
import type { Surface } from "@openwork/cdp";
import {
  clickButton,
  clickText,
  control,
  createAndSelectWorkspace,
  currentHash,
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
import { eventually, liteLlm, needs, test, unmetNeeds } from "@openwork/testkit";
import type { TestNeeds } from "@openwork/testkit";

const PROVIDER_NAME = "LiteLLM Gateway";
const MODEL_ID = "openwork-custom-endpoint-witness-model";
const REPLY = "The custom OpenAI-dialect endpoint route is working.";
const APPLY_PENDING_TEXT = "Changes are saved, not active yet";
const SAVE_CONFIRMATION_TEXTS = [
  "Apply changes on the Environment page to finish setting it up",
  "It becomes selectable when the running session finishes and the engine reloads",
];
const REQUEST_TIMEOUT_MS = 15_000;
const TEST_CONNECTION_TIMEOUT_MS = 60_000;
const OPEN_FORM_TIMEOUT_MS = 180_000;
const RESPAWN_TIMEOUT_MS = 240_000;
const placementCommand = process.env.OPENWORK_EVAL_DAYTONA?.trim() === "1" ? "daytona" : "docker";
const requirements: TestNeeds = { optIn: ["OPENWORK_EVAL_E2E_TESTS"], commands: [placementCommand] };
const missingRequirements = unmetNeeds(requirements, process.env);
const title = missingRequirements.length > 0
  ? `Custom endpoint OpenAI dialect skipped — needs: ${missingRequirements.join(", ")}`
  : "an OpenAI-compatible custom endpoint works end to end across workspaces";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

async function readCustomEndpointFormModelIds(app: Surface): Promise<string[]> {
  const value = await evalIn(app, `[...document.querySelectorAll('input[id^="cep-model-id-"]')].map((input) => input.value)`);
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) {
    throw new Error(`Custom endpoint model id inputs were not readable: ${JSON.stringify(value)}`);
  }
  return value;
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

/** Create a second local workspace through the app's own control action and select it. */
async function createSecondWorkspace(app: Surface, path: string, excludeWorkspaceId: string): Promise<string> {
  await waitFor(app, `window.__openworkControl.listActions()
    .some((action) => action.id === "workspace.create" && !action.disabled)`, {
    timeoutMs: 60_000,
    label: "workspace.create enabled",
  });
  await control(app, "workspace.create", { path }, { timeoutMs: 90_000 });
  await waitFor(app, `(() => {
    const match = /\\/workspace\\/([^/?#]+)/.exec(window.location.hash);
    return Boolean(match && match[1] && match[1] !== ${JSON.stringify(excludeWorkspaceId)});
  })()`, { timeoutMs: 120_000, label: "second workspace selected" });
  const hash = await currentHash(app);
  const workspaceId = /\/workspace\/([^/?#]+)/.exec(hash)?.[1] ?? "";
  if (!workspaceId) throw new Error("Second workspace creation did not produce a workspace ID.");
  await go(app, `/workspace/${workspaceId}/session`);
  await waitUntilInteractive(app, { timeoutMs: 60_000 });
  return workspaceId;
}

test.skipIf(missingRequirements.length > 0)(title, { timeout: 30 * 60_000 }, async ({ evidence, place }) => {
  needs(requirements);

  await using gateway = await liteLlm({ place, modelId: MODEL_ID, reply: REPLY });
  await using desktop = await launchDesktop({
    name: "custom-endpoint-openai-dialect",
    host: place.host(),
  });

  const { workspaceId } = await createAndSelectWorkspace(desktop, {
    path: `/tmp/openwork-custom-endpoint-oai-${Date.now()}`,
  });

  const baselineProviders = await readRuntimeProviders(desktop);

  // --- Add the custom endpoint through the UI -------------------------------
  // The OpenCode engine must actually be connected before "Connect provider"
  // opens: it loads the provider catalog first and only opens on success.
  await waitForProviderCatalogReady(desktop, workspaceId);
  await openAiSettings(desktop, workspaceId);
  await openCustomEndpointForm(desktop, OPEN_FORM_TIMEOUT_MS);

  await fill(desktop, "#cep-name", PROVIDER_NAME);
  await clickRadioOption(desktop, "cep-dialect-openai");
  await fill(desktop, "#cep-base-url", gateway.baseUrl);
  await clickRadioOption(desktop, "cep-auth-bearer");
  await fill(desktop, "#cep-credential", gateway.apiKey);

  // Test connection: the server-side probe reaches the gateway directly. A
  // browser fetch from the renderer would have hit LiteLLM's CORS policy —
  // this proves the probe actually ran on the OpenWork local server process.
  await clickButton(desktop, "Test connection", { timeoutMs: TEST_CONNECTION_TIMEOUT_MS });
  await waitFor(desktop, `[...document.querySelectorAll('input[id^="cep-model-id-"]')]
    .some((input) => input.value === ${JSON.stringify(MODEL_ID)})`, {
    timeoutMs: TEST_CONNECTION_TIMEOUT_MS,
    label: "discovered custom endpoint model",
  });
  const discoveredModelIds = await readCustomEndpointFormModelIds(desktop);
  const discoveredTheWitnessModel = discoveredModelIds.includes(MODEL_ID);
  evidence.recordAssertionEvidence(
    "Test connection discovered the LiteLLM witness model through the server-side probe",
    `Discovered model ids after Test connection: ${JSON.stringify(discoveredModelIds)}.`,
    discoveredTheWitnessModel,
  );
  expect(discoveredTheWitnessModel).toBe(true);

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
  const credentialField = savedOptions?.apiKey;
  const carriesEnvReference = typeof credentialField === "string"
    && /^\{env:[A-Za-z_][A-Za-z0-9_]*\}$/.test(credentialField);
  const leaksLiteralCredential = JSON.stringify(savedEntry ?? {}).includes(gateway.apiKey);
  evidence.recordAssertionEvidence(
    "The saved provider entry references the credential by env var, never inline",
    `New provider ${JSON.stringify(newProviderId)} options.apiKey = ${JSON.stringify(credentialField)}.`,
    newProviderId.length > 0 && carriesEnvReference && !leaksLiteralCredential,
  );
  expect(newProviderId).not.toBe("");
  expect(carriesEnvReference).toBe(true);
  expect(leaksLiteralCredential).toBe(false);

  // The `{env:KEY}` indirection is only real if KEY actually holds the
  // credential in the store the engine loads at spawn.
  const credentialEnvKey = typeof credentialField === "string"
    ? credentialField.replace(/^\{env:/, "").replace(/\}$/, "")
    : "";
  const storedCredential = await readUserEnvValue(desktop, credentialEnvKey);
  const credentialReachedEnvStore = storedCredential === gateway.apiKey;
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
  const witnessModel = models.find((candidate) =>
    candidate.selectable && candidate.providerName === PROVIDER_NAME && candidate.id === MODEL_ID);
  const modelAvailable = witnessModel !== undefined;
  evidence.recordAssertionEvidence(
    "The custom endpoint's model became selectable under its own provider after reconnect",
    `Selectable models: ${JSON.stringify(models.filter((model) => model.selectable).map((model) => ({ id: model.id, providerName: model.providerName })))}.`,
    modelAvailable,
  );
  expect(modelAvailable).toBe(true);
  if (!witnessModel) throw new Error("The custom endpoint witness model was not selectable.");
  const selected: ModelFacts = await selectModel(desktop, MODEL_ID, { provider: PROVIDER_NAME });
  expect(selected.selected).toBe(true);
  const desktopCheckpoint = await gateway.checkpoint();
  await sendComposerMessage(desktop, "ping");
  await waitFor(desktop, `[...document.querySelectorAll('[data-message-role="assistant"]')]
    .some((message) => (message.innerText ?? "").includes(${JSON.stringify(REPLY)}))`, {
    timeoutMs: 120_000,
    label: "deterministic custom endpoint reply",
  });
  const assistant = await waitForAssistantReply(desktop, { timeoutMs: 10_000 });
  const replyRendered = assistant.text.includes(REPLY);
  evidence.recordAssertionEvidence(
    "The deterministic upstream reply rendered in the desktop conversation",
    `Latest assistant message: ${JSON.stringify(assistant.text)}.`,
    replyRendered,
  );
  expect(replyRendered).toBe(true);

  // Prove the gateway was actually reached with the right credential — not
  // merely that the UI looked happy. The client authenticates to LiteLLM
  // with the master key (gateway.apiKey); LiteLLM rewrites that to the
  // upstream key before forwarding, so the witness only ever sees
  // gateway.upstreamKey. That rewrite landing at the witness is the proof.
  const upstreamRequest = await gateway.waitForUpstreamRequest({
    after: desktopCheckpoint,
    model: MODEL_ID,
    key: gateway.upstreamKey,
    timeoutMs: 60_000,
  });
  const masterKeyReachedUpstream = (await gateway.upstreamRequests({ after: desktopCheckpoint }))
    .some((request) => request.tokenId === gateway.tokenId(gateway.apiKey));
  evidence.recordAssertionEvidence(
    "The desktop's chat request actually traversed the gateway with the configured credential",
    `Upstream saw model ${upstreamRequest.model} at sequence ${upstreamRequest.sequence}; no master-key fingerprint reached the witness.`,
    upstreamRequest.model === MODEL_ID && !masterKeyReachedUpstream,
  );
  expect(masterKeyReachedUpstream).toBe(false);

  // --- Applies to every workspace, not just the one it was added from ------
  const secondWorkspaceId = await createSecondWorkspace(
    desktop,
    `/tmp/openwork-custom-endpoint-oai-second-${Date.now()}`,
    workspaceId,
  );
  // A brand new workspace gets its own engine wiring; nothing downstream works
  // until it is serving, and `waitUntilInteractive` does not prove that.
  await waitForProviderCatalogReady(desktop, secondWorkspaceId);
  const secondWorkspaceModels = await eventually(() => readAvailableModels(desktop), {
    within: 60_000,
    intervalMs: 2_000,
    label: "custom endpoint model listed in a brand new workspace",
    until: (available) => available.some((model) =>
      model.selectable && model.providerName === PROVIDER_NAME && model.id === MODEL_ID),
  });
  const modelInSecondWorkspace = secondWorkspaceModels.some((model) =>
    model.selectable && model.providerName === PROVIDER_NAME && model.id === MODEL_ID);
  evidence.recordAssertionEvidence(
    "The custom endpoint's model is available in a brand new workspace without re-adding it",
    `Workspace ${secondWorkspaceId} selectable models: ${JSON.stringify(secondWorkspaceModels.filter((model) => model.selectable).map((model) => model.id))}.`,
    modelInSecondWorkspace,
  );
  expect(modelInSecondWorkspace).toBe(true);

  // --- Remove the endpoint ---------------------------------------------------
  await openAiSettings(desktop, secondWorkspaceId);
  // `removeCustomEndpointAction` deletes the entry and then calls
  // `refreshProviders({ dispose: true })`. That refresh talks to the engine for
  // the selected workspace, and it is NOT in the try's happy path: if it throws,
  // `removeProviderFromState` never runs, so the row stays on screen under a
  // "Failed to disconnect provider" banner even though the delete already
  // succeeded. Observed exactly that with a second workspace whose engine was
  // not serving yet (400 opencode_unconfigured), so gate on readiness here too.
  await waitForProviderCatalogReady(desktop, secondWorkspaceId);
  await waitForText(desktop, PROVIDER_NAME, { timeoutMs: 30_000 });
  const disconnected = await evalIn(desktop, `(() => {
    const title = [...document.querySelectorAll("span")]
      .find((element) => (element.textContent ?? "").trim() === ${JSON.stringify(PROVIDER_NAME)});
    let row = title?.parentElement ?? null;
    while (row && !row.querySelector("button")) row = row.parentElement;
    const button = [...(row?.querySelectorAll("button") ?? [])]
      .find((entry) => (entry.textContent ?? "").trim() === "Disconnect");
    if (!(button instanceof HTMLButtonElement) || button.disabled) return false;
    button.click();
    return true;
  })()`);
  if (disconnected !== true) throw new Error(`Could not click Disconnect on the ${PROVIDER_NAME} row.`);
  await waitFor(desktop, `!document.body.innerText.includes(${JSON.stringify(PROVIDER_NAME)})`, {
    timeoutMs: 30_000,
    label: "custom endpoint removed from AI settings",
  });

  const providersAfterRemoval = await readRuntimeProviders(desktop);
  const removedFromServer = !(newProviderId in providersAfterRemoval);
  evidence.recordAssertionEvidence(
    "The custom endpoint is gone from the server's runtime provider map after removal",
    `Provider ${JSON.stringify(newProviderId)} present after removal: ${String(newProviderId in providersAfterRemoval)}.`,
    removedFromServer,
  );
  expect(removedFromServer).toBe(true);

  await go(desktop, `/workspace/${secondWorkspaceId}/session`);
  await waitUntilInteractive(desktop, { timeoutMs: 60_000 });
  const modelsAfterRemoval = await eventually(() => readAvailableModels(desktop), {
    within: 60_000,
    intervalMs: 2_000,
    label: "removed custom endpoint model absent from the picker",
    until: (available) => !available.some((model) => model.id === MODEL_ID && model.selectable),
  });
  const modelStillListed = modelsAfterRemoval.some((model) => model.id === MODEL_ID && model.selectable);
  evidence.recordAssertionEvidence(
    "The removed endpoint's model no longer appears in the model picker",
    `Selectable models after removal: ${JSON.stringify(modelsAfterRemoval.filter((model) => model.selectable).map((model) => model.id))}.`,
    !modelStillListed,
  );
  expect(modelStillListed).toBe(false);
});
