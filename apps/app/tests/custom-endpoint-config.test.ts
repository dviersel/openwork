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
  test("anthropic + bearer writes the Authorization header itself", () => {
    const config = buildCustomEndpointConfig(draft());
    expect(config.npm).toBe("@ai-sdk/anthropic");
    expect(config.name).toBe("Corp Claude");
    expect(config.options).toEqual({
      baseURL: "https://gw.corp.example/anthropic/v1",
      apiKey: "",
      headers: {
        "X-Corp-Tenant": "applab",
        Authorization: "Bearer {env:CEP_CORP_CLAUDE_API_KEY}",
      },
    });
  });

  // Regression guard: @ai-sdk/anthropic@2 has no authToken option, so the old
  // shape was silently dropped and createAnthropic threw on the missing key.
  test("anthropic + bearer never emits authToken and keeps an apiKey placeholder", () => {
    const config = buildCustomEndpointConfig(draft());
    expect(config.options).not.toHaveProperty("authToken");
    expect(config.options).toHaveProperty("apiKey", "");
    expect(config.options).toHaveProperty(
      ["headers", "Authorization"],
      "Bearer {env:CEP_CORP_CLAUDE_API_KEY}",
    );
  });

  test("anthropic + x-api-key puts the env reference on apiKey", () => {
    const config = buildCustomEndpointConfig(draft({ authScheme: "x-api-key" }));
    expect(config.options).toEqual({
      baseURL: "https://gw.corp.example/anthropic/v1",
      apiKey: "{env:CEP_CORP_CLAUDE_API_KEY}",
      headers: { "X-Corp-Tenant": "applab" },
    });
  });

  // The empty apiKey is required: createAnthropic derives an x-api-key header
  // from loadApiKey(), which throws when no key and no env var are present.
  test("anthropic + custom-header carries the credential beside an apiKey placeholder", () => {
    const config = buildCustomEndpointConfig(
      draft({ authScheme: "custom-header", authHeaderName: "X-Corp-Token" }),
    );
    expect(config.options).toEqual({
      baseURL: "https://gw.corp.example/anthropic/v1",
      apiKey: "",
      headers: { "X-Corp-Tenant": "applab", "X-Corp-Token": "{env:CEP_CORP_CLAUDE_API_KEY}" },
    });
    expect(config.options).not.toHaveProperty("authToken");
  });

  test("openai + custom-header also gets the apiKey placeholder", () => {
    const config = buildCustomEndpointConfig(
      draft({ dialect: "openai", authScheme: "custom-header", authHeaderName: "X-Corp-Token" }),
    );
    expect(config.npm).toBe("@ai-sdk/openai-compatible");
    expect(config.options).toEqual({
      baseURL: "https://gw.corp.example/anthropic/v1",
      apiKey: "",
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

  test("omits the headers key entirely when a scheme needs no header", () => {
    const config = buildCustomEndpointConfig(draft({ authScheme: "x-api-key", headers: {} }));
    expect(config.options).toEqual({
      baseURL: "https://gw.corp.example/anthropic/v1",
      apiKey: "{env:CEP_CORP_CLAUDE_API_KEY}",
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
