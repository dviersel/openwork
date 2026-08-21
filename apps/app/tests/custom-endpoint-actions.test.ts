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

  test("refuses to save a provider key this feature does not own", async () => {
    const { client, calls } = stubClient();
    await expect(saveCustomEndpoint(client, draft({ providerId: "lpr_anthropic_team" }), "secret-value"))
      .rejects.toThrow("lpr_anthropic_team is not a custom endpoint.");
    expect(calls).toEqual([]);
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
