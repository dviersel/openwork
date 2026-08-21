import { isReservedEnvKey, isValidEnvKey } from "./env-file.js";

/**
 * Merge the user env store into the engine's spawn environment.
 *
 * The desktop shell already injects the store into every child it spawns, so
 * the engine inherits it there. A standalone `openwork-server` does not, which
 * is why `{env:VAR}` references in a provider config resolve on desktop and
 * silently fail headless. This closes that gap.
 *
 * Explicit wiring always wins over the store, and reserved keys are never
 * taken from it, so a tampered store file cannot shadow the engine's config
 * path, tokens, or process identity.
 */
export function mergeEnvStoreIntoEngineEnv(
  engineEnv: Record<string, string | undefined>,
  storeEntries: Array<{ key: string; value: string }>,
): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = { ...engineEnv };
  for (const entry of storeEntries) {
    const key = entry.key.trim();
    const value = entry.value.trim();
    if (!value) continue;
    if (!isValidEnvKey(key) || isReservedEnvKey(key)) continue;
    if (merged[key] !== undefined) continue;
    merged[key] = entry.value;
  }
  return merged;
}
