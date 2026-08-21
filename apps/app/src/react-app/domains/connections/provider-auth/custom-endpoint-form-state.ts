import { t } from "@/i18n";

import {
  customEndpointAuthSchemes,
  deriveCustomEndpointIds,
  validateCustomEndpointDraft,
  type CustomEndpointAuthScheme,
  type CustomEndpointDialect,
  type CustomEndpointDraft,
  type CustomEndpointModelDraft,
} from "./custom-endpoint-config";
import type { CustomEndpointProbeRequest, CustomEndpointProbeResponse } from "./custom-endpoint-actions";

/**
 * Every field the custom endpoint form needs, plus the bookkeeping that
 * derivation and reconciliation depend on (`envKeyTouched`). All transitions
 * live here as pure functions so they can be tested without rendering
 * anything — see custom-endpoint-form.tsx for the thin shell that calls them.
 */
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
  /**
   * A provider id is immutable once created — it is the key the engine's
   * config and the env store's credential reference both point at. Set when
   * editing so `setName` cannot re-derive it out from under the existing
   * entry (that would PATCH a new provider into existence and strand the
   * old one, credential and all).
   */
  providerIdLocked: boolean;
  probeDetail: string | null;
  error: string | null;
};

const DEFAULT_DIALECT: CustomEndpointDialect = "anthropic";

export function initialFormState(
  editing: CustomEndpointDraft | null,
  taken: string[],
): CustomEndpointFormState {
  if (editing) {
    return {
      name: editing.name,
      dialect: editing.dialect,
      baseUrl: editing.baseUrl,
      authScheme: editing.authScheme,
      authHeaderName: editing.authHeaderName ?? "",
      // Never prefilled: a blank credential means "keep the stored one" on save.
      credential: "",
      credentialEnvKey: editing.credentialEnvKey,
      envKeyTouched: true,
      headersText: Object.keys(editing.headers).length > 0 ? JSON.stringify(editing.headers) : "",
      models: editing.models,
      providerId: editing.providerId,
      providerIdLocked: true,
      probeDetail: null,
      error: null,
    };
  }
  const { providerId, credentialEnvKey } = deriveCustomEndpointIds("", taken);
  return {
    name: "",
    dialect: DEFAULT_DIALECT,
    baseUrl: "",
    authScheme: customEndpointAuthSchemes(DEFAULT_DIALECT)[0],
    authHeaderName: "",
    credential: "",
    credentialEnvKey,
    envKeyTouched: false,
    headersText: "",
    models: [],
    providerId,
    providerIdLocked: false,
    probeDetail: null,
    error: null,
  };
}

export function setName(
  state: CustomEndpointFormState,
  name: string,
  taken: string[],
): CustomEndpointFormState {
  if (state.providerIdLocked) {
    return { ...state, name };
  }
  const derived = deriveCustomEndpointIds(name, taken);
  return {
    ...state,
    name,
    providerId: derived.providerId,
    credentialEnvKey: state.envKeyTouched ? state.credentialEnvKey : derived.credentialEnvKey,
  };
}

export function setDialect(
  state: CustomEndpointFormState,
  dialect: CustomEndpointDialect,
): CustomEndpointFormState {
  const available = customEndpointAuthSchemes(dialect);
  const authScheme = available.includes(state.authScheme) ? state.authScheme : available[0];
  return { ...state, dialect, authScheme };
}

export function setEnvKey(state: CustomEndpointFormState, key: string): CustomEndpointFormState {
  return { ...state, credentialEnvKey: key, envKeyTouched: true };
}

export function applyProbeResult(
  state: CustomEndpointFormState,
  result: CustomEndpointProbeResponse,
): CustomEndpointFormState {
  if (!result.ok) {
    return { ...state, error: result.detail, probeDetail: null };
  }
  const models =
    result.models.length > 0
      ? result.models.map((model) => ({
          id: model.id,
          wireId: null,
          name: model.name ?? model.id,
          catalog: model.catalog,
        }))
      : state.models;
  return { ...state, models, probeDetail: result.detail, error: null };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Empty text means "no extra headers"; anything else must be a JSON object of strings. */
function parseHeadersText(headersText: string): Record<string, string> | null {
  const trimmed = headersText.trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string") return null;
    headers[key] = value;
  }
  return headers;
}

export function toProbeRequest(state: CustomEndpointFormState): CustomEndpointProbeRequest {
  return {
    dialect: state.dialect,
    baseUrl: state.baseUrl,
    authScheme: state.authScheme,
    authHeaderName: state.authScheme === "custom-header" ? state.authHeaderName : null,
    credential: state.credential,
    headers: parseHeadersText(state.headersText) ?? {},
  };
}

export function toDraft(
  state: CustomEndpointFormState,
): { draft: CustomEndpointDraft; credential: string | null } | { error: string } {
  const headers = parseHeadersText(state.headersText);
  if (headers === null) {
    return { error: t("providers.custom_endpoint_headers_invalid") };
  }

  const draft: CustomEndpointDraft = {
    providerId: state.providerId,
    name: state.name,
    dialect: state.dialect,
    baseUrl: state.baseUrl,
    authScheme: state.authScheme,
    authHeaderName: state.authScheme === "custom-header" ? state.authHeaderName : null,
    credentialEnvKey: state.credentialEnvKey,
    headers,
    models: state.models,
  };

  const invalid = validateCustomEndpointDraft(draft);
  if (invalid) return { error: invalid };

  const credential = state.credential.trim();
  return { draft, credential: credential ? credential : null };
}
