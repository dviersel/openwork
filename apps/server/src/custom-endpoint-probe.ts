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
