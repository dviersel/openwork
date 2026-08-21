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
const BEARER_HEADER = "Authorization";
const BEARER_REFERENCE_PATTERN = /^Bearer\s+\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/;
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
  authHeader: Record<string, string>;
} {
  const reference = envReference(draft.credentialEnvKey);
  if (draft.authScheme === "custom-header") {
    const headerName = draft.authHeaderName?.trim() ?? "";
    // The empty apiKey is load-bearing: createAnthropic / createOpenAICompatible
    // refuse to run without one. See PLACEHOLDER_APIKEY below.
    return { apiKey: "", authHeader: headerName ? { [headerName]: reference } : {} };
  }
  if (draft.authScheme === "bearer") {
    // @ai-sdk/openai-compatible already sends apiKey as a Bearer token; the
    // Anthropic SDK has no equivalent option, so the header is written by hand.
    return draft.dialect === "anthropic"
      ? { apiKey: "", authHeader: { [BEARER_HEADER]: `Bearer ${reference}` } }
      : { apiKey: reference, authHeader: {} };
  }
  return { apiKey: reference, authHeader: {} };
}

export function buildCustomEndpointConfig(draft: CustomEndpointDraft): ProviderConfig {
  const auth = authOptions(draft);
  // The auth header goes on last so a stale static header of the same name
  // cannot shadow the credential.
  const headers = { ...draft.headers, ...auth.authHeader };

  // PLACEHOLDER_APIKEY: when the credential travels in a header, apiKey is still
  // written as an empty string. createAnthropic always derives an `x-api-key`
  // header via loadApiKey(), which throws when neither apiKey nor
  // ANTHROPIC_API_KEY is set; loadApiKey returns any string as-is, so `""`
  // yields a harmless empty header that the explicit headers — spread after
  // `x-api-key` — override.
  const options: Record<string, unknown> = { baseURL: draft.baseUrl.trim() };
  if (auth.apiKey !== undefined) options.apiKey = auth.apiKey;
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

/** Finds the `Authorization: Bearer {env:KEY}` header the bearer scheme writes. */
function readBearerHeader(headers: Record<string, string>): { name: string; envKey: string } | null {
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() !== BEARER_HEADER.toLowerCase()) continue;
    const match = BEARER_REFERENCE_PATTERN.exec(value);
    if (match) return { name, envKey: match[1] };
  }
  return null;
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

  // Bearer is detected before the generic header scan below: its header also
  // holds an env reference, so the scan would claim it as a custom header.
  const bearer = readBearerHeader(headers);
  if (bearer) {
    authScheme = "bearer";
    credentialEnvKey = bearer.envKey;
    delete headers[bearer.name];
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
