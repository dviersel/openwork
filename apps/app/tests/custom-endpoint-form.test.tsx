/** @jsxImportSource react */
import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import type { CustomEndpointDraft } from "../src/react-app/domains/connections/provider-auth/custom-endpoint-config";
import {
  CustomEndpointForm,
  type CustomEndpointFormProps,
} from "../src/react-app/domains/connections/provider-auth/custom-endpoint-form";

function editingDraft(overrides: Partial<CustomEndpointDraft> = {}): CustomEndpointDraft {
  return {
    providerId: "cep_corp_claude",
    name: "Corp Claude",
    dialect: "anthropic",
    baseUrl: "https://gateway.corp.example.com/v1",
    authScheme: "custom-header",
    authHeaderName: "X-Api-Key",
    credentialEnvKey: "CEP_CORP_CLAUDE_API_KEY",
    headers: {},
    models: [{ id: "claude-sonnet-4-5", wireId: null, name: "Claude Sonnet 4.5", catalog: null }],
    ...overrides,
  };
}

const baseProps: Omit<CustomEndpointFormProps, "editing"> = {
  takenProviderIds: [],
  busy: false,
  error: null,
  onProbe: async () => ({ ok: true, detail: "", models: [] }),
  onSave: async () => {},
  onCancel: () => {},
};

describe("CustomEndpointForm", () => {
  test("renders the Anthropic auth options including x-api-key", () => {
    const html = renderToStaticMarkup(<CustomEndpointForm {...baseProps} editing={null} />);
    expect(html).toContain("API key header (x-api-key)");
    expect(html).toContain("Base URL");
  });

  test("renders the header name field for the custom-header scheme", () => {
    const html = renderToStaticMarkup(<CustomEndpointForm {...baseProps} editing={editingDraft()} />);
    expect(html).toContain("Header name");
  });

  test("does not prefill the credential when editing", () => {
    const html = renderToStaticMarkup(<CustomEndpointForm {...baseProps} editing={editingDraft()} />);
    const credentialTag = /<input[^>]*id="cep-credential"[^>]*>/.exec(html);
    expect(credentialTag).not.toBeNull();
    expect(credentialTag?.[0]).not.toMatch(/value="[^"]+"/);
  });
});
