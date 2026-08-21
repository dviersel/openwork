import {
  buildCustomEndpointConfig,
  isCustomEndpointProviderKey,
  parseCustomEndpointConfig,
  validateCustomEndpointDraft,
  type CustomEndpointDraft,
} from "./custom-endpoint-config";

export type CustomEndpointProbeRequest = {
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

export type CustomEndpointProbeResponse = {
  ok: boolean;
  detail: string;
  models: CustomEndpointProbeModel[];
};

/**
 * The slice of the OpenWork server client these actions need. Narrow on
 * purpose: it makes the orchestration testable with a plain object.
 */
export type CustomEndpointClient = {
  listGlobalProviders(): Promise<{ provider: Record<string, Record<string, unknown>> }>;
  patchGlobalProviders(update: Record<string, unknown>): Promise<{ reload: string }>;
  probeProviderEndpoint(input: CustomEndpointProbeRequest): Promise<CustomEndpointProbeResponse>;
  upsertUserEnv(entries: Array<{ key: string; value: string }>): Promise<unknown>;
  deleteUserEnv(key: string): Promise<unknown>;
};

export async function listCustomEndpoints(client: CustomEndpointClient): Promise<CustomEndpointDraft[]> {
  const { provider } = await client.listGlobalProviders();
  const drafts: CustomEndpointDraft[] = [];
  for (const [providerId, entry] of Object.entries(provider)) {
    if (!isCustomEndpointProviderKey(providerId)) continue;
    const draft = parseCustomEndpointConfig(providerId, entry);
    // An unparseable owned entry is skipped rather than thrown: one hand-edited
    // block must not make the whole list unreadable.
    if (draft) drafts.push(draft);
  }
  return drafts.sort((left, right) => left.name.localeCompare(right.name));
}

export async function saveCustomEndpoint(
  client: CustomEndpointClient,
  draft: CustomEndpointDraft,
  credential: string | null,
): Promise<{ reload: string }> {
  if (!isCustomEndpointProviderKey(draft.providerId)) {
    throw new Error(`${draft.providerId} is not a custom endpoint.`);
  }
  const invalid = validateCustomEndpointDraft(draft);
  if (invalid) throw new Error(invalid);

  // The credential must exist before the entry that references it, or the
  // engine reload in patchGlobalProviders reads an unresolvable {env:...}.
  const value = credential?.trim() ?? "";
  if (value) {
    await client.upsertUserEnv([{ key: draft.credentialEnvKey, value }]);
  }

  return await client.patchGlobalProviders({
    [draft.providerId]: buildCustomEndpointConfig(draft),
  });
}

export async function removeCustomEndpoint(
  client: CustomEndpointClient,
  draft: Pick<CustomEndpointDraft, "providerId" | "credentialEnvKey">,
): Promise<void> {
  if (!isCustomEndpointProviderKey(draft.providerId)) {
    throw new Error(`${draft.providerId} is not a custom endpoint.`);
  }
  await client.patchGlobalProviders({ [draft.providerId]: null });
  if (draft.credentialEnvKey.trim()) {
    await client.deleteUserEnv(draft.credentialEnvKey);
  }
}
