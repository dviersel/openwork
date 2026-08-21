import { describe, expect, test } from "bun:test";
import { mergeEnvStoreIntoEngineEnv } from "./engine-env.js";

describe("mergeEnvStoreIntoEngineEnv", () => {
  test("adds store values the engine env does not already define", () => {
    const result = mergeEnvStoreIntoEngineEnv(
      { OPENCODE_CONFIG: "/tmp/runtime.json" },
      [{ key: "CEP_CORP_CLAUDE_API_KEY", value: "secret-value" }],
    );
    expect(result).toEqual({
      OPENCODE_CONFIG: "/tmp/runtime.json",
      CEP_CORP_CLAUDE_API_KEY: "secret-value",
    });
  });

  test("never lets a store value override wiring the server set deliberately", () => {
    const result = mergeEnvStoreIntoEngineEnv(
      { OPENWORK_SERVER_TOKEN: "real-token" },
      [{ key: "OPENWORK_SERVER_TOKEN", value: "tampered" }],
    );
    expect(result.OPENWORK_SERVER_TOKEN).toBe("real-token");
  });

  test("explicit wiring beats the store even for a key that is not reserved", () => {
    // The existing OPENWORK_SERVER_TOKEN case is also caught by the reserved-key
    // check, so it cannot distinguish precedence. This key is not reserved, so
    // only the `merged[key] !== undefined` guard can keep the wired value.
    const result = mergeEnvStoreIntoEngineEnv(
      { CEP_CORP_CLAUDE_API_KEY: "wired-value" },
      [{ key: "CEP_CORP_CLAUDE_API_KEY", value: "store-value" }],
    );
    expect(result.CEP_CORP_CLAUDE_API_KEY).toBe("wired-value");
  });

  test("skips reserved keys even when the engine env has no such entry", () => {
    const result = mergeEnvStoreIntoEngineEnv({}, [
      { key: "OPENCODE_CONFIG", value: "/tmp/hijack.json" },
      { key: "OPENWORK_RUNTIME_DB", value: "/tmp/hijack.sqlite" },
    ]);
    expect(result).toEqual({});
  });

  test("skips malformed keys", () => {
    const result = mergeEnvStoreIntoEngineEnv({}, [
      { key: "2BAD", value: "x" },
      { key: "has-dash", value: "x" },
      { key: "GOOD_KEY", value: "x" },
    ]);
    expect(result).toEqual({ GOOD_KEY: "x" });
  });

  test("skips empty values so an unset variable is not shadowed by a blank", () => {
    expect(mergeEnvStoreIntoEngineEnv({}, [{ key: "BLANK", value: "   " }])).toEqual({});
  });

  test("does not mutate its input", () => {
    const engineEnv = { OPENCODE_CONFIG: "/tmp/runtime.json" };
    mergeEnvStoreIntoEngineEnv(engineEnv, [{ key: "CEP_X_API_KEY", value: "v" }]);
    expect(engineEnv).toEqual({ OPENCODE_CONFIG: "/tmp/runtime.json" });
  });
});
