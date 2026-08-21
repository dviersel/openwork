import { describe, expect, test } from "bun:test";

import type {
  CustomEndpointDraft,
  CustomEndpointModelDraft,
} from "../src/react-app/domains/connections/provider-auth/custom-endpoint-config";
import type { CustomEndpointProbeResponse } from "../src/react-app/domains/connections/provider-auth/custom-endpoint-actions";
import {
  applyProbeResult,
  initialFormState,
  setDialect,
  setEnvKey,
  setName,
  toDraft,
  toProbeRequest,
  type CustomEndpointFormState,
} from "../src/react-app/domains/connections/provider-auth/custom-endpoint-form-state";

function editingDraft(overrides: Partial<CustomEndpointDraft> = {}): CustomEndpointDraft {
  return {
    providerId: "cep_corp_claude",
    name: "Corp Claude",
    dialect: "anthropic",
    baseUrl: "https://gateway.corp.example.com/v1",
    authScheme: "x-api-key",
    authHeaderName: null,
    credentialEnvKey: "CEP_CORP_CLAUDE_API_KEY",
    headers: {},
    models: [{ id: "claude-sonnet-4-5", wireId: null, name: "Claude Sonnet 4.5", catalog: null }],
    ...overrides,
  };
}

function completeState(overrides: Partial<CustomEndpointFormState> = {}): CustomEndpointFormState {
  const named = setName(initialFormState(null, []), "Corp Claude", []);
  const seededModels: CustomEndpointModelDraft[] = [
    { id: "claude-sonnet-4-5", wireId: null, name: "Claude Sonnet 4.5", catalog: null },
  ];
  return {
    ...named,
    baseUrl: "https://gateway.corp.example.com/v1",
    models: seededModels,
    ...overrides,
  };
}

describe("custom-endpoint-form-state", () => {
  test("setName derives providerId and credentialEnvKey", () => {
    const state = setName(initialFormState(null, []), "Corp Claude", []);
    expect(state.providerId).toBe("cep_corp_claude");
    expect(state.credentialEnvKey).toBe("CEP_CORP_CLAUDE_API_KEY");
  });

  test("setEnvKey stops the derivation", () => {
    let state = initialFormState(null, []);
    state = setEnvKey(state, "MY_KEY");
    state = setName(state, "Other Name", []);
    expect(state.credentialEnvKey).toBe("MY_KEY");
    expect(state.envKeyTouched).toBe(true);
    expect(state.providerId).toBe("cep_other_name");
  });

  test("initialFormState on an editing draft freezes identity", () => {
    const state = initialFormState(editingDraft(), []);
    expect(state.providerId).toBe("cep_corp_claude");
    expect(state.credentialEnvKey).toBe("CEP_CORP_CLAUDE_API_KEY");
    expect(state.credential).toBe("");
    expect(state.envKeyTouched).toBe(true);
    expect(state.providerIdLocked).toBe(true);
  });

  test("editing an endpoint never lets a name change move its provider id", () => {
    const editing = editingDraft({ providerId: "cep_acme_gateway", credentialEnvKey: "CEP_ACME_GATEWAY_API_KEY" });
    const state = initialFormState(editing, ["cep_acme_gateway"]);
    const renamed = setName(state, "Acme Prod", ["cep_acme_gateway"]);
    expect(renamed.providerId).toBe("cep_acme_gateway");
    expect(renamed.credentialEnvKey).toBe(editing.credentialEnvKey);
    expect(renamed.name).toBe("Acme Prod");
  });

  test('setDialect("openai") resets an unavailable auth scheme', () => {
    // A fresh form defaults to the anthropic dialect with authScheme "x-api-key".
    const state = initialFormState(null, []);
    expect(state.authScheme).toBe("x-api-key");
    const next = setDialect(state, "openai");
    expect(next.authScheme).toBe("bearer");
  });

  test('setDialect("openai") keeps an available auth scheme', () => {
    const state: CustomEndpointFormState = { ...initialFormState(null, []), authScheme: "custom-header" };
    const next = setDialect(state, "openai");
    expect(next.authScheme).toBe("custom-header");
  });

  test("toProbeRequest carries the typed credential and parsed headers", () => {
    const state: CustomEndpointFormState = {
      ...initialFormState(null, []),
      headersText: '{"X-Corp-Tenant":"applab"}',
      credential: "typed-secret",
    };
    const request = toProbeRequest(state);
    expect(request.headers).toEqual({ "X-Corp-Tenant": "applab" });
    expect(request.credential).toBe("typed-secret");
  });

  test("applyProbeResult with models replaces the model table and stores the detail", () => {
    const state = initialFormState(null, []);
    const result: CustomEndpointProbeResponse = {
      ok: true,
      detail: "Found 1 model.",
      models: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", catalog: { reasoning: true } }],
    };
    const next = applyProbeResult(state, result);
    expect(next.models).toEqual([
      { id: "claude-sonnet-4-5", wireId: null, name: "Claude Sonnet 4.5", catalog: { reasoning: true } },
    ]);
    expect(next.probeDetail).toBe("Found 1 model.");
    expect(next.error).toBeNull();
  });

  test("applyProbeResult with no models keeps the table and shows the detail", () => {
    const seededModels: CustomEndpointModelDraft[] = [
      { id: "claude-sonnet-4-5", wireId: null, name: "Claude Sonnet 4.5", catalog: null },
    ];
    const state: CustomEndpointFormState = { ...initialFormState(null, []), models: seededModels };
    const result: CustomEndpointProbeResponse = {
      ok: true,
      detail: "Reachable. This gateway has no model list — add model ids by hand.",
      models: [],
    };
    const next = applyProbeResult(state, result);
    expect(next.models).toBe(seededModels);
    expect(next.probeDetail).toBe(result.detail);
  });

  test("applyProbeResult with ok false records the detail as an error", () => {
    const state = initialFormState(null, []);
    const result: CustomEndpointProbeResponse = {
      ok: false,
      detail: "Authentication failed (HTTP 401). Check the credential.",
      models: [],
    };
    const next = applyProbeResult(state, result);
    expect(next.error).toBe(result.detail);
    expect(next.models).toEqual(state.models);
  });

  test("toDraft rejects malformed extra headers", () => {
    const state = completeState({ headersText: "{" });
    expect(toDraft(state)).toEqual({ error: "Extra headers must be valid JSON." });
  });

  test("toDraft rejects a non-object extra headers value", () => {
    const state = completeState({ headersText: "[]" });
    expect(toDraft(state)).toEqual({ error: "Extra headers must be valid JSON." });
  });

  test("toDraft surfaces validateCustomEndpointDraft failures", () => {
    const state = completeState({ models: [] });
    expect(toDraft(state)).toEqual({ error: "Add at least one model." });
  });

  test("toDraft returns a valid draft and the typed credential", () => {
    const state = completeState({ credential: "secret-value" });
    const result = toDraft(state);
    if ("error" in result) throw new Error(`expected a draft, got error: ${result.error}`);
    expect(result.draft.providerId).toBe("cep_corp_claude");
    expect(result.credential).toBe("secret-value");
  });

  test("toDraft returns a null credential when the field is blank", () => {
    const state = completeState({ credential: "   " });
    const result = toDraft(state);
    if ("error" in result) throw new Error(`expected a draft, got error: ${result.error}`);
    expect(result.credential).toBeNull();
    expect(result.draft.providerId).toBe("cep_corp_claude");
  });

  test("toDraft carries probe catalog metadata into the draft", () => {
    const probed = applyProbeResult(initialFormState(null, []), {
      ok: true,
      detail: "Found 1 model.",
      models: [{ id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", catalog: { reasoning: true } }],
    });
    const state = completeState({ models: probed.models });
    const result = toDraft(state);
    if ("error" in result) throw new Error(`expected a draft, got error: ${result.error}`);
    expect(result.draft.models[0]?.catalog).toEqual({ reasoning: true });
  });
});
