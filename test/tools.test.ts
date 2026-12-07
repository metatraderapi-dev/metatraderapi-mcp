import { afterEach, describe, expect, it } from "vitest";
import { READ_TOOLS, TRADE_TOOLS } from "../src/server.js";
import { ACCOUNT, OTHER_ACCOUNT, TEST_KEY, connect, mockFetch } from "./helpers.js";

const POSITION = { ticket: 101, symbol: "EURUSD.m", orderType: 0, lots: 0.1, volume: 1000, openPrice: 1.08, profit: 3.2 };
const POSITION_STR = { ticket: 102, symbol: "XAUUSD", orderType: "Sell", lots: 0.01, volume: 100, openPrice: 2400 };
const PENDING = { ticket: 201, symbol: "EURUSD.m", orderType: "BuyLimit", lots: 0.2, volume: 2000, openPrice: 1.05 };
const PENDING_NUM = { ticket: 202, symbol: "GBPUSD", orderType: 5, lots: 0.1, volume: 1000, openPrice: 1.3 };
const FILLED = { ticket: 301, symbol: "EURUSD.m", orderType: 0, lots: 0.1, volume: 1000, openPrice: 1.081, state: 10009 };

let session: Awaited<ReturnType<typeof connect>> | undefined;
afterEach(async () => {
  await session?.close();
  session = undefined;
});

describe("tool registration and trading gate", () => {
  it("registers only read tools by default, all read-only annotated", async () => {
    const { fetch } = mockFetch({});
    session = await connect({}, fetch);
    const { tools } = await session.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...READ_TOOLS].sort());
    for (const t of tools) {
      expect(t.annotations?.readOnlyHint).toBe(true);
      expect(t.annotations?.destructiveHint).toBe(false);
      expect(t.description?.length).toBeGreaterThan(10);
      expect(t.inputSchema.type).toBe("object");
    }
  });

  it("registers trading tools only when allowTrading is true, annotated destructive", async () => {
    const { fetch } = mockFetch({});
    session = await connect({ allowTrading: true }, fetch);
    const { tools } = await session.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...READ_TOOLS, ...TRADE_TOOLS].sort());
    for (const name of TRADE_TOOLS) {
      const t = tools.find((x) => x.name === name)!;
      expect(t.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false });
    }
  });

  it("refuses to call a trading tool when trading is disabled, and sends nothing", async () => {
    const { fetch, calls } = mockFetch({ "/OrderSend": { body: FILLED } });
    session = await connect({}, fetch);
    const r = await session.call("place_order", { symbol: "EURUSD.m", operation: "Buy", volume: 0.1 }).catch((e: Error) => ({ isError: true, text: e.message }));
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("never uses the word terminal in tool names or descriptions", async () => {
    const { fetch } = mockFetch({});
    session = await connect({ allowTrading: true }, fetch);
    const { tools } = await session.client.listTools();
    expect(JSON.stringify(tools).toLowerCase()).not.toContain("terminal");
    expect((session.client.getInstructions() ?? "").toLowerCase()).not.toContain("terminal");
  });
});

describe("read tools", () => {
  it("check_connection: ping + checkConnect with the key header and account id", async () => {
    const { fetch, calls } = mockFetch({ "/Ping": { body: "pong" }, "/CheckConnect": { body: true } });
    session = await connect({}, fetch);
    const r = await session.call("check_connection");
    expect(r.json).toEqual({ accountId: ACCOUNT, apiConnection: "ok", brokerConnected: true });
    expect(calls.map((c) => c.path)).toEqual(["/Ping", "/CheckConnect"]);
    expect(calls[0]!.headers["x-api-key"]).toBe(TEST_KEY);
    expect(calls[0]!.query.get("id")).toBe(ACCOUNT);
  });

  it("list_connections: all accounts, or one account", async () => {
    const all = { connections: [{ id: ACCOUNT, status: "ACTIVE", connected: true, platform: "MT5" }] };
    const { fetch, calls } = mockFetch({
      "/ConnectState": (req) => ({ body: req.query.get("id") ? all.connections[0] : all }),
    });
    session = await connect({}, fetch);
    expect((await session.call("list_connections")).json).toEqual(all);
    expect(calls[0]!.query.has("id")).toBe(false);
    expect((await session.call("list_connections", { account_id: ACCOUNT })).json.id).toBe(ACCOUNT);
    expect(calls[1]!.query.get("id")).toBe(ACCOUNT);
  });

  it("get_account_summary: default account and per-call account_id", async () => {
    const summary = { balance: 1000, equity: 1003.2, freeMargin: 900, currency: "USD", synced: true };
    const { fetch, calls } = mockFetch({ "/AccountSummary": { body: summary } });
    session = await connect({}, fetch);
    expect((await session.call("get_account_summary")).json).toEqual(summary);
    await session.call("get_account_summary", { account_id: OTHER_ACCOUNT });
    expect(calls.map((c) => c.query.get("id"))).toEqual([ACCOUNT, OTHER_ACCOUNT]);
  });

  it("asks for an account id when none is configured, without calling the API", async () => {
    const { fetch, calls } = mockFetch({ "/AccountSummary": { body: {} } });
    session = await connect({ accountId: undefined }, fetch);
    const r = await session.call("get_account_summary");
    expect(r.isError).toBe(true);
    expect(r.text).toContain("account_id");
    expect(r.text).toContain("list_connections");
    expect(calls).toHaveLength(0);
  });

  it("get_open_positions / get_pending_orders split OpenedOrders by type", async () => {
    const { fetch } = mockFetch({ "/OpenedOrders": { body: [POSITION, POSITION_STR, PENDING, PENDING_NUM] } });
    session = await connect({}, fetch);
    const pos = await session.call("get_open_positions");
    expect(pos.json.positions.map((o: { ticket: number }) => o.ticket)).toEqual([101, 102]);
    const pend = await session.call("get_pending_orders");
    expect(pend.json.orders.map((o: { ticket: number }) => o.ticket)).toEqual([201, 202]);
    const filtered = await session.call("get_open_positions", { symbol: "XAUUSD" });
    expect(filtered.json.count).toBe(1);
  });

  it("get_order_history: sends the date range and caps the rows", async () => {
    const orders = Array.from({ length: 5 }, (_, i) => ({ ...POSITION, ticket: i }));
    const { fetch, calls } = mockFetch({ "/OrderHistory": { body: { orders, partialResponse: false } } });
    session = await connect({}, fetch);
    const r = await session.call("get_order_history", { from: "2026-12-01T00:00:00Z", to: "2026-12-05T00:00:00Z", limit: 2 });
    expect(calls[0]!.query.get("from")).toBe("2026-12-01T00:00:00Z");
    expect(calls[0]!.query.get("to")).toBe("2026-12-05T00:00:00Z");
    expect(r.json).toMatchObject({ count: 2, total: 5, truncated: true, partialResponse: false });
    expect(r.json.orders.map((o: { ticket: number }) => o.ticket)).toEqual([3, 4]);
  });

  it("get_order_history: rejects an invalid date locally", async () => {
    const { fetch, calls } = mockFetch({});
    session = await connect({}, fetch);
    const r = await session.call("get_order_history", { from: "yesterday-ish", to: "2026-12-05T00:00:00Z" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("nothing was sent");
    expect(calls).toHaveLength(0);
  });

  it("list_symbols: with substring search", async () => {
    const { fetch } = mockFetch({ "/SymbolList": { body: ["EURUSD.m", "GBPUSD.m", "XAUUSD.m"] } });
    session = await connect({}, fetch);
    expect((await session.call("list_symbols")).json.count).toBe(3);
    expect((await session.call("list_symbols", { search: "eur" })).json.symbols).toEqual(["EURUSD.m"]);
  });

  it("get_quotes: one symbol uses GetQuote, several use GetQuoteMany", async () => {
    const q = { symbol: "EURUSD.m", bid: 1.08, ask: 1.0802, time: "2026-12-07T10:00:00Z" };
    const { fetch, calls } = mockFetch({ "/GetQuote": { body: q }, "/GetQuoteMany": { body: [q, { ...q, symbol: "GBPUSD.m" }] } });
    session = await connect({}, fetch);
    expect((await session.call("get_quotes", { symbols: ["EURUSD.m"] })).json.quotes).toEqual([q]);
    expect((await session.call("get_quotes", { symbols: ["EURUSD.m", "GBPUSD.m"] })).json.quotes).toHaveLength(2);
    expect(calls[1]!.path).toBe("/GetQuoteMany");
    expect(calls[1]!.query.get("symbols")).toBe("EURUSD.m,GBPUSD.m");
  });

  it("get_symbol_params", async () => {
    const p = { symbol: "EURUSD.m", symbolInfo: { digits: 5, points: 0.00001, stopsLevel: 0, freezeLevel: 0 }, symbolGroup: { minVolume: 100, maxVolume: 1000000, volumeStep: 100 } };
    const { fetch, calls } = mockFetch({ "/SymbolParams": { body: p } });
    session = await connect({}, fetch);
    expect((await session.call("get_symbol_params", { symbol: "EURUSD.m" })).json).toEqual(p);
    expect(calls[0]!.query.get("symbol")).toBe("EURUSD.m");
  });

  it("get_price_history: from/to range, bars mode, and a missing range", async () => {
    const bars = Array.from({ length: 10 }, (_, i) => ({ time: `2026-12-0${(i % 9) + 1}T00:00:00Z`, open: 1, high: 1, low: 1, close: 1 + i }));
    const { fetch, calls } = mockFetch({ "/PriceHistory": { body: bars }, "/PriceHistoryEx": { body: bars.slice(0, 3) } });
    session = await connect({}, fetch);
    const r = await session.call("get_price_history", { symbol: "EURUSD.m", timeframe: "H1", from: "2026-12-01T00:00:00Z", to: "2026-12-02T00:00:00Z", limit: 4 });
    expect(r.json).toMatchObject({ count: 4, total: 10, truncated: true });
    expect(r.json.bars[3].close).toBe(10);
    expect(calls[0]!.query.get("timeFrame")).toBe("H1");
    const ex = await session.call("get_price_history", { symbol: "EURUSD.m", timeframe: "M15", bars: 3 });
    expect(ex.json.count).toBe(3);
    expect(calls[1]!.path).toBe("/PriceHistoryEx");
    expect(calls[1]!.query.get("numBars")).toBe("3");
    const bad = await session.call("get_price_history", { symbol: "EURUSD.m", timeframe: "H1" });
    expect(bad.isError).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it("get_required_margin", async () => {
    const { fetch, calls } = mockFetch({ "/RequiredMargin": { body: 108.5 } });
    session = await connect({}, fetch);
    const r = await session.call("get_required_margin", { symbol: "EURUSD.m", operation: "Buy", volume: 0.1 });
    expect(r.json.requiredMargin).toBe(108.5);
    expect(calls[0]!.query.get("operation")).toBe("Buy");
    expect(calls[0]!.query.get("lots")).toBe("0.1");
  });

  it("get_economic_calendar: no account id, filters passed through", async () => {
    const news = { count: 1, stale: false, updatedAt: "2026-12-07T00:00:00Z", events: [{ title: "NFP", country: "USD", impact: "High" }] };
    const { fetch, calls } = mockFetch({ "/news": { body: news } });
    session = await connect({}, fetch);
    expect((await session.call("get_economic_calendar", { country: "USD", impact: "High" })).json).toEqual(news);
    expect(calls[0]!.query.has("id")).toBe(false);
    expect(calls[0]!.query.get("country")).toBe("USD");
  });

  it("reads are retried by the SDK on 503 and reported clearly when the connection is not ready", async () => {
    const notReady = { status: 503, body: { error: "TERMINAL_UNREACHABLE", retryable: true } };
    const { fetch, calls } = mockFetch({ "/AccountSummary": [notReady, { body: { balance: 1 } }] });
    session = await connect({}, fetch);
    expect((await session.call("get_account_summary")).json).toEqual({ balance: 1 });
    expect(calls).toHaveLength(2);
  });

  it("a 401 is reported as an error with a do-not-retry hint", async () => {
    const { fetch, calls } = mockFetch({ "/AccountSummary": { status: 401, body: { error: "invalid api key" } } });
    session = await connect({}, fetch);
    const r = await session.call("get_account_summary");
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Do not retry");
    expect(calls).toHaveLength(1);
  });
});

describe("trading tools", () => {
  it("place_order: sends the order with a clientOrderId and reports completion", async () => {
    const { fetch, calls } = mockFetch({ "/OrderSend": { body: FILLED } });
    session = await connect({ allowTrading: true }, fetch);
    const r = await session.call("place_order", { symbol: "EURUSD.m", operation: "Buy", volume: 0.1, stoploss: 1.07, expert_id: 42 });
    expect(r.isError).toBe(false);
    expect(r.json).toMatchObject({ action: "place_order", completed: true, state: 10009 });
    const q = calls[0]!.query;
    expect(q.get("symbol")).toBe("EURUSD.m");
    expect(q.get("operation")).toBe("Buy");
    expect(q.get("volume")).toBe("0.1");
    expect(q.get("stoploss")).toBe("1.07");
    expect(q.get("expertId")).toBe("42");
    expect(q.get("clientOrderId")).toMatch(/^mtapi-[0-9a-f]{24}$/);
    expect(r.json.order.clientOrderId).toBe(q.get("clientOrderId"));
  });

  it("place_order: a broker refusal is reported with its meaning, not as executed", async () => {
    const { fetch } = mockFetch({ "/OrderSend": { body: { ...FILLED, state: 10019 } } });
    session = await connect({ allowTrading: true }, fetch);
    const r = await session.call("place_order", { symbol: "EURUSD.m", operation: "Sell", volume: 100, client_order_id: "my-1" });
    expect(r.json).toMatchObject({ completed: false, state: 10019, stateMeaning: "There is not enough money to complete the request" });
  });

  it("place_order: a TIMEOUT is never retried and tells the model to check open positions", async () => {
    const { fetch, calls } = mockFetch({ "/OrderSend": { status: 503, body: { error: "TIMEOUT" } } });
    session = await connect({ allowTrading: true }, fetch);
    const r = await session.call("place_order", { symbol: "EURUSD.m", operation: "Buy", volume: 0.1 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("may have been executed");
    expect(r.text).toContain("get_open_positions");
    expect(r.text).toContain("Do NOT call this tool again");
    expect(calls).toHaveLength(1);
  });

  it("place_order: a 500 and a connection drop are also 'may have executed', sent once", async () => {
    for (const reply of [{ status: 500, body: { error: "TERMINAL_ERROR" } }, { status: 503, body: { error: "TERMINAL_NOT_CONNECTED" } }, { status: 522, body: "" }]) {
      const { fetch, calls } = mockFetch({ "/OrderSend": reply });
      session = await connect({ allowTrading: true }, fetch);
      const r = await session.call("place_order", { symbol: "EURUSD.m", operation: "Buy", volume: 0.1 });
      expect(r.text).toContain("may have been executed");
      expect(calls).toHaveLength(1);
      await session.close();
      session = undefined;
    }
  });

  it("place_order: a network failure after sending is 'may have executed'", async () => {
    let n = 0;
    const failing = (async () => {
      n++;
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    }) as unknown as typeof fetch;
    session = await connect({ allowTrading: true }, failing);
    const r = await session.call("place_order", { symbol: "EURUSD.m", operation: "Buy", volume: 0.1 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("may have been executed");
    expect(n).toBe(1);
  });

  it("place_order: a NOT_SENT 503 is retried by the SDK (safe), then succeeds", async () => {
    const unreachable = { status: 503, body: { error: "TERMINAL_UNREACHABLE", retryable: true } };
    const { fetch, calls } = mockFetch({ "/OrderSend": [unreachable, { body: FILLED }] });
    session = await connect({ allowTrading: true }, fetch);
    const r = await session.call("place_order", { symbol: "EURUSD.m", operation: "Buy", volume: 0.1 });
    expect(r.json.completed).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.query.get("clientOrderId")).toBe(calls[1]!.query.get("clientOrderId"));
  });

  it("place_order: a 400 is refused, not 'may have executed'", async () => {
    const { fetch } = mockFetch({ "/OrderSend": { status: 400, body: { error: "BAD_REQUEST", message: "invalid volume" } } });
    session = await connect({ allowTrading: true }, fetch);
    const r = await session.call("place_order", { symbol: "EURUSD.m", operation: "Buy", volume: 0.1 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("refused");
    expect(r.text).not.toContain("may have been executed");
  });

  it("modify_order", async () => {
    const { fetch, calls } = mockFetch({ "/OrderModify": { body: { ...FILLED, stopLoss: 1.06 } } });
    session = await connect({ allowTrading: true }, fetch);
    const r = await session.call("modify_order", { ticket: 301, stoploss: 1.06 });
    expect(r.json).toMatchObject({ action: "modify_order", completed: true });
    expect(calls[0]!.query.get("ticket")).toBe("301");
    expect(calls[0]!.query.get("stoploss")).toBe("1.06");
    expect(calls[0]!.query.has("takeprofit")).toBe(false);
  });

  it("close_position: partial close, and a timeout is not retried", async () => {
    const { fetch, calls } = mockFetch({ "/OrderClose": [{ body: { ...FILLED, closePrice: 1.09 } }, { status: 503, body: { error: "TIMEOUT" } }] });
    session = await connect({ allowTrading: true }, fetch);
    const r = await session.call("close_position", { ticket: 301, lots: 0.05 });
    expect(r.json).toMatchObject({ action: "close_position", completed: true });
    expect(calls[0]!.query.get("lots")).toBe("0.05");
    const t = await session.call("close_position", { ticket: 301 });
    expect(t.text).toContain("may have been executed");
    expect(calls).toHaveLength(2);
  });

  it("delete_pending_order", async () => {
    const { fetch, calls } = mockFetch({ "/OrderDelete": { body: { ...PENDING, state: 10009 } } });
    session = await connect({ allowTrading: true }, fetch);
    const r = await session.call("delete_pending_order", { ticket: 201, account_id: OTHER_ACCOUNT });
    expect(r.json.completed).toBe(true);
    expect(calls[0]!.query.get("id")).toBe(OTHER_ACCOUNT);
    expect(calls[0]!.query.get("ticket")).toBe("201");
  });

  it("rejects invalid trade input before sending", async () => {
    const { fetch, calls } = mockFetch({ "/OrderSend": { body: FILLED } });
    session = await connect({ allowTrading: true }, fetch);
    const r = await session.call("place_order", { symbol: "EURUSD.m", operation: "BuyNow", volume: -1 });
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("wording", () => {
  it("error texts use connection wording, never the raw connection codes", async () => {
    const { fetch } = mockFetch({ "/OrderSend": { status: 500, body: { error: "TERMINAL_ERROR", message: "terminal fault" } } });
    session = await connect({ allowTrading: true }, fetch);
    const r = await session.call("place_order", { symbol: "EURUSD.m", operation: "Buy", volume: 0.1 });
    expect(r.text).toContain("CONNECTION_FAULT");
    expect(r.text.toLowerCase()).not.toContain("terminal");
  });
});
