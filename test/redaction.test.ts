import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { redact } from "../src/redact.js";
import { TEST_KEY, connect, mockFetch } from "./helpers.js";

describe("redact()", () => {
  it("removes the configured key and anything shaped like a key", () => {
    expect(redact(`key=${TEST_KEY}`, [TEST_KEY])).toBe("key=[REDACTED]");
    expect(redact("x mt5api_abcDEF123 y mt5mgmt_zzz")).toBe("x mt5api_[REDACTED] y mt5mgmt_[REDACTED]");
    expect(redact("customkey123 here", ["customkey123"])).toBe("[REDACTED] here");
  });
});

describe("config", () => {
  it("requires MTAPI_KEY and never echoes it", () => {
    expect(() => loadConfig({})).toThrow(/MTAPI_KEY is not set/);
    const bad = "mt5api_with space";
    try {
      loadConfig({ MTAPI_KEY: bad });
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).not.toContain("with space");
    }
  });

  it("trading defaults to off and parses booleans strictly", () => {
    expect(loadConfig({ MTAPI_KEY: TEST_KEY }).allowTrading).toBe(false);
    expect(loadConfig({ MTAPI_KEY: TEST_KEY, MTAPI_ALLOW_TRADING: "true" }).allowTrading).toBe(true);
    expect(loadConfig({ MTAPI_KEY: TEST_KEY, MTAPI_ALLOW_TRADING: "0" }).allowTrading).toBe(false);
    expect(() => loadConfig({ MTAPI_KEY: TEST_KEY, MTAPI_ALLOW_TRADING: "maybe" })).toThrow(/true or false/);
    expect(loadConfig({ MTAPI_KEY: TEST_KEY, MTAPI_ACCOUNT_ID: " abc " }).accountId).toBe("abc");
  });
});

describe("key redaction in tool output", () => {
  it("an API answer that echoes the key is redacted in results", async () => {
    const { fetch } = mockFetch({ "/AccountSummary": { body: { balance: 1, note: `your key ${TEST_KEY}` } } });
    const s = await connect({}, fetch);
    const r = await s.call("get_account_summary");
    expect(r.text).not.toContain(TEST_KEY);
    expect(r.text).toContain("[REDACTED]");
    await s.close();
  });

  it("an error message that echoes the key is redacted", async () => {
    const { fetch } = mockFetch({ "/AccountSummary": { status: 403, body: { error: "FORBIDDEN", message: `key ${TEST_KEY} is read-only` } } });
    const s = await connect({}, fetch);
    const r = await s.call("get_account_summary");
    expect(r.isError).toBe(true);
    expect(r.text).not.toContain(TEST_KEY);
    await s.close();
  });

  it("a non-standard key is redacted too", async () => {
    const odd = "Zq9-custom-key-value";
    const { fetch } = mockFetch({ "/Ping": { body: "pong" }, "/CheckConnect": { status: 500, body: { error: "TERMINAL_ERROR", message: odd } } });
    const s = await connect({ apiKey: odd }, fetch);
    const r = await s.call("check_connection");
    expect(r.text).not.toContain(odd);
    await s.close();
  });

  it("tool listings and server info never contain the key", async () => {
    const { fetch } = mockFetch({});
    const s = await connect({ allowTrading: true }, fetch);
    const { tools } = await s.client.listTools();
    expect(JSON.stringify(tools)).not.toContain(TEST_KEY);
    expect(JSON.stringify(s.client.getServerVersion())).not.toContain(TEST_KEY);
    await s.close();
  });
});
