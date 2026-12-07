import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import {
  ApiError,
  AuthError,
  BadRequest,
  ConnectionNotReady,
  ErrorCodes,
  MetaTraderApi,
  NetworkError,
  NotFound,
  OPERATIONS,
  PaymentRequired,
  RateLimited,
  isFilled,
  retcodeMeaning,
  stateOf,
} from "metatraderapi";
import type { Order } from "metatraderapi";
import { z } from "zod";
import type { Config } from "./config.js";
import { redact } from "./redact.js";

export const SERVER_NAME = "metatraderapi-mcp";
export const SERVER_VERSION = "1.0.0";

export const READ_TOOLS = [
  "check_connection",
  "list_connections",
  "get_account_summary",
  "get_open_positions",
  "get_pending_orders",
  "get_order_history",
  "list_symbols",
  "get_quotes",
  "get_symbol_params",
  "get_price_history",
  "get_required_margin",
  "get_economic_calendar",
] as const;

export const TRADE_TOOLS = ["place_order", "modify_order", "close_position", "delete_pending_order"] as const;

const TIMEFRAMES = ["M1", "M2", "M3", "M4", "M5", "M6", "M10", "M12", "M15", "M20", "M30", "H1", "H2", "H3", "H4", "H6", "H8", "H12", "D1", "W1", "MN1"] as const;

const READ_ANNOTATIONS: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const TRADE_ANNOTATIONS: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

const MAY_HAVE_EXECUTED =
  "OUTCOME UNKNOWN: the request may have been executed at the broker. Do NOT call this tool again to retry. " +
  "First call get_open_positions and get_pending_orders (and get_order_history for closes) to see what actually happened, then tell the user.";

const INSTRUCTIONS = [
  "MetaTrader API (metatraderapi.net): read and, when enabled, trade MT4/MT5 accounts through their API connection.",
  "Most tools take an optional account_id (UUID); without it the configured default account is used. list_connections shows the account ids of this API key.",
  "Brokers name symbols differently (EURUSD, EURUSD.m, XAUUSDm): resolve names with list_symbols before quoting or trading. Volumes are in lots.",
  "Trading tools exist only when the server was started with MTAPI_ALLOW_TRADING=true. Never retry a trade tool after an error: check get_open_positions first.",
].join(" ");

const accountIdField = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .optional()
  .describe("Account id (UUID). Optional when a default account is configured; list_connections shows the ids.");

const dateField = (what: string) =>
  z.string().trim().min(1).describe(`${what}: ISO 8601 UTC (e.g. 2026-12-01T00:00:00Z) or unix seconds`);

const symbolField = z.string().trim().min(1).max(64).describe("Symbol name exactly as the broker lists it (see list_symbols)");
const ticketField = z.number().int().nonnegative().describe("Ticket number of the position or order");

export interface ServerDeps {
  /** Custom fetch (tests). */
  fetch?: typeof fetch;
  /** Custom sleep between retries (tests). */
  sleep?: (ms: number) => Promise<void>;
}

/** Raw API error codes -> the neutral names the SDK exposes (ErrorCodes.*). */
const NEUTRAL_CODES: ReadonlyArray<[string, string]> = [
  [ErrorCodes.CONNECTION_UNREACHABLE, "CONNECTION_UNREACHABLE"],
  [ErrorCodes.CONNECTION_NOT_READY, "CONNECTION_NOT_READY"],
  [ErrorCodes.CONNECTION_FAULT, "CONNECTION_FAULT"],
  [ErrorCodes.ENDPOINT_NOT_AVAILABLE, "ENDPOINT_NOT_AVAILABLE"],
];

/** Error text in the API's own wording: connection / seat / account. */
function neutralWording(s: string): string {
  let out = s;
  for (const [raw, neutral] of NEUTRAL_CODES) out = out.split(raw).join(neutral);
  return out.replace(/\bterminals\b/gi, "connections").replace(/\bterminal\b/gi, "connection");
}

/** A local input problem: nothing was sent to the API. */
class InputError extends Error {}

function toDate(value: string, what: string): Date | number {
  if (/^\d{1,13}$/.test(value)) return Number(value);
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw new InputError(`${what} is not a valid date: use ISO 8601 (e.g. 2026-12-01T00:00:00Z) or unix seconds`);
  return new Date(t);
}

function isMarketPosition(o: Order): boolean {
  const t = o.orderType;
  if (typeof t === "number") return t === 0 || t === 1;
  const s = String(t).replace(/[\s_-]/g, "").toLowerCase();
  return s === "buy" || s === "sell" || s === "0" || s === "1";
}

function cap<T>(items: T[], limit: number, keep: "first" | "last" = "first"): { items: T[]; total: number; truncated: boolean } {
  if (items.length <= limit) return { items, total: items.length, truncated: false };
  return { items: keep === "first" ? items.slice(0, limit) : items.slice(-limit), total: items.length, truncated: true };
}

/** Builds the MCP server. Trading tools are registered only when `config.allowTrading` is true. */
export function createServer(config: Config, deps: ServerDeps = {}): McpServer {
  const api = new MetaTraderApi({
    apiKey: config.apiKey,
    accountId: config.accountId,
    baseUrl: config.baseUrl,
    fetch: deps.fetch,
    sleep: deps.sleep,
  });
  const secrets = [config.apiKey];

  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS });

  const text = (s: string, isError = false): CallToolResult => ({
    content: [{ type: "text", text: redact(s, secrets) }],
    ...(isError ? { isError: true } : {}),
  });
  const ok = (data: unknown): CallToolResult => text(JSON.stringify(data));

  function accountOf(args: { account_id?: string }): string {
    const id = args.account_id ?? config.accountId;
    if (!id) throw new InputError("no account selected: pass account_id, or set MTAPI_ACCOUNT_ID. list_connections shows the account ids.");
    return id;
  }

  function describeError(err: unknown, trade: boolean): string {
    if (err instanceof InputError || err instanceof TypeError) return `Invalid input, nothing was sent: ${err.message}`;
    if (err instanceof AuthError) {
      return `${err.message}. The API key was refused for this account. Do not retry: check MTAPI_KEY and the account id.`;
    }
    if (err instanceof RateLimited) {
      const wait = err.retryAfterSeconds !== null ? ` Wait ${err.retryAfterSeconds} s before the next call.` : "";
      return `${err.message}. Rate limited.${wait}${err.isAuthFlood ? " Too many failed authentications from this IP: do not retry." : ""}`;
    }
    if (trade) {
      const notSent =
        err instanceof BadRequest || err instanceof PaymentRequired || err instanceof NotFound || err instanceof ConnectionNotReady;
      const msg = err instanceof Error ? err.message : String(err);
      if (!notSent) return `${msg}. ${MAY_HAVE_EXECUTED}`;
      return `${msg}. The API refused the request. Do not loop on retries; fix the cause first.`;
    }
    if (err instanceof ConnectionNotReady) {
      return `${err.message}. The account's connection is not ready yet; check list_connections and try again later.`;
    }
    if (err instanceof NetworkError) return `${err.message}. The API could not be reached.`;
    if (err instanceof ApiError) return err.message;
    return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  }

  type Handler<A> = (args: A) => Promise<unknown>;
  function wrap<A>(handler: Handler<A>, trade: boolean): (args: A) => Promise<CallToolResult> {
    return async (args: A) => {
      try {
        const out = await handler(args);
        return typeof out === "string" ? text(out) : ok(out);
      } catch (err) {
        return text(neutralWording(describeError(err, trade)), true);
      }
    };
  }

  // ---- read tools -----------------------------------------------------------

  server.registerTool(
    "check_connection",
    {
      title: "Check connection",
      description: "Checks that the API key, the account id and the account's API connection work, and whether the account is connected to its broker.",
      inputSchema: { account_id: accountIdField },
      annotations: READ_ANNOTATIONS,
    },
    wrap(async (args) => {
      const accountId = accountOf(args);
      const pong = await api.ping({ accountId });
      const brokerConnected = await api.checkConnect({ accountId });
      return { accountId, apiConnection: pong === "pong" ? "ok" : pong, brokerConnected };
    }, false),
  );

  server.registerTool(
    "list_connections",
    {
      title: "List connections",
      description:
        "Lists the accounts (seats) of this API key with their connection status, platform (MT4/MT5), broker server and login. Pass account_id for one account only.",
      inputSchema: { account_id: z.string().trim().min(1).max(100).optional().describe("Only this account id (UUID)") },
      annotations: READ_ANNOTATIONS,
    },
    wrap(async (args) => api.connectState(args.account_id), false),
  );

  server.registerTool(
    "get_account_summary",
    {
      title: "Account summary",
      description: "Balance, equity, margin, free margin, margin level, leverage, currency and whether the data is live (synced).",
      inputSchema: { account_id: accountIdField },
      annotations: READ_ANNOTATIONS,
    },
    wrap(async (args) => api.accountSummary({ accountId: accountOf(args) }), false),
  );

  server.registerTool(
    "get_open_positions",
    {
      title: "Open positions",
      description: "Open market positions (Buy/Sell) with ticket, symbol, lots, open price, SL/TP and floating profit.",
      inputSchema: {
        account_id: accountIdField,
        symbol: z.string().trim().min(1).max(64).optional().describe("Only positions of this symbol"),
      },
      annotations: READ_ANNOTATIONS,
    },
    wrap(async (args) => {
      const orders = await api.openedOrders({ accountId: accountOf(args) });
      const positions = orders.filter((o) => isMarketPosition(o) && (!args.symbol || o.symbol === args.symbol));
      return { count: positions.length, positions };
    }, false),
  );

  server.registerTool(
    "get_pending_orders",
    {
      title: "Pending orders",
      description: "Pending orders (limit, stop and stop-limit) with ticket, symbol, type, lots, price, SL/TP and expiration.",
      inputSchema: {
        account_id: accountIdField,
        symbol: z.string().trim().min(1).max(64).optional().describe("Only orders of this symbol"),
      },
      annotations: READ_ANNOTATIONS,
    },
    wrap(async (args) => {
      const orders = await api.openedOrders({ accountId: accountOf(args) });
      const pending = orders.filter((o) => !isMarketPosition(o) && (!args.symbol || o.symbol === args.symbol));
      return { count: pending.length, orders: pending };
    }, false),
  );

  server.registerTool(
    "get_order_history",
    {
      title: "Order history",
      description: "Closed trades between two dates (UTC). Returns at most `limit` rows (default 200) and says when it truncated.",
      inputSchema: {
        account_id: accountIdField,
        from: dateField("Start"),
        to: dateField("End"),
        limit: z.number().int().min(1).max(2000).default(200).describe("Maximum rows to return (1-2000, default 200)"),
      },
      annotations: READ_ANNOTATIONS,
    },
    wrap(async (args) => {
      const history = await api.orderHistory(toDate(args.from, "from"), toDate(args.to, "to"), { accountId: accountOf(args) });
      const c = cap(history.orders, args.limit, "last");
      return {
        count: c.items.length,
        total: c.total,
        truncated: c.truncated,
        partialResponse: history.partialResponse,
        orders: c.items,
      };
    }, false),
  );

  server.registerTool(
    "list_symbols",
    {
      title: "List symbols",
      description: "Symbol names exactly as this broker uses them (e.g. EURUSD.m). Use them for quotes, history and orders.",
      inputSchema: {
        account_id: accountIdField,
        search: z.string().trim().min(1).max(64).optional().describe("Case-insensitive substring filter, e.g. EUR or XAU"),
      },
      annotations: READ_ANNOTATIONS,
    },
    wrap(async (args) => {
      const all = await api.symbolList({ accountId: accountOf(args) });
      const q = args.search?.toLowerCase();
      const symbols = q ? all.filter((s) => s.toLowerCase().includes(q)) : all;
      return { count: symbols.length, symbols };
    }, false),
  );

  server.registerTool(
    "get_quotes",
    {
      title: "Quotes",
      description: "Current bid/ask (and time) for one or more symbols.",
      inputSchema: {
        account_id: accountIdField,
        symbols: z.array(symbolField).min(1).max(50).describe("One to 50 broker symbol names"),
      },
      annotations: READ_ANNOTATIONS,
    },
    wrap(async (args) => {
      const accountId = accountOf(args);
      const quotes = args.symbols.length === 1 ? [await api.getQuote(args.symbols[0]!, { accountId })] : await api.getQuoteMany(args.symbols, { accountId });
      return { quotes };
    }, false),
  );

  server.registerTool(
    "get_symbol_params",
    {
      title: "Symbol parameters",
      description:
        "Trading parameters of a symbol: digits, point, contract size, spread, stops level (points), min/max volume and volume step (lots x 10000), swaps and sessions.",
      inputSchema: { account_id: accountIdField, symbol: symbolField },
      annotations: READ_ANNOTATIONS,
    },
    wrap(async (args) => api.symbolParams(args.symbol, { accountId: accountOf(args) }), false),
  );

  server.registerTool(
    "get_price_history",
    {
      title: "Price history",
      description:
        "OHLC candles for a symbol. Either from + to, or bars (the last N bars up to `to`, or up to now; `to` is then read in broker server time). Returns at most `limit` bars, newest kept.",
      inputSchema: {
        account_id: accountIdField,
        symbol: symbolField,
        timeframe: z.enum(TIMEFRAMES).describe("Candle timeframe"),
        from: dateField("Start").optional(),
        to: dateField("End (default: now)").optional(),
        bars: z.number().int().min(1).max(5000).optional().describe("Number of bars ending at `to` (instead of `from`)"),
        limit: z.number().int().min(1).max(5000).default(500).describe("Maximum bars returned (default 500)"),
      },
      annotations: READ_ANNOTATIONS,
    },
    wrap(async (args) => {
      const accountId = accountOf(args);
      const to = args.to ? toDate(args.to, "to") : new Date();
      let bars;
      if (args.bars !== undefined) {
        bars = await api.priceHistoryEx(args.symbol, to, args.bars, args.timeframe, { accountId });
      } else {
        if (!args.from) throw new InputError("pass either from (with optional to) or bars");
        bars = await api.priceHistory(args.symbol, toDate(args.from, "from"), to, args.timeframe, { accountId });
      }
      const c = cap(bars, args.limit, "last");
      return { symbol: args.symbol, timeframe: args.timeframe, count: c.items.length, total: c.total, truncated: c.truncated, bars: c.items };
    }, false),
  );

  server.registerTool(
    "get_required_margin",
    {
      title: "Required margin",
      description: "Margin an order would need, in the account currency. Nothing is sent to the broker.",
      inputSchema: {
        account_id: accountIdField,
        symbol: symbolField,
        operation: z.enum(OPERATIONS).describe("Order type"),
        volume: z.number().positive().describe("Volume in lots, e.g. 0.1"),
        price: z.number().positive().optional().describe("Price (optional; default: current price)"),
      },
      annotations: READ_ANNOTATIONS,
    },
    wrap(async (args) => {
      const margin = await api.requiredMargin(args.symbol, args.volume, args.operation, args.price, { accountId: accountOf(args) });
      return { symbol: args.symbol, operation: args.operation, volume: args.volume, requiredMargin: margin };
    }, false),
  );

  server.registerTool(
    "get_economic_calendar",
    {
      title: "Economic calendar",
      description: "This week's economic events (title, country, impact, time UTC, forecast, previous). Not tied to an account.",
      inputSchema: {
        country: z.string().trim().min(1).max(10).optional().describe("Currency/country code, e.g. USD or EUR"),
        impact: z.enum(["High", "Medium", "Low", "Holiday"]).optional().describe("Only events of this impact"),
      },
      annotations: READ_ANNOTATIONS,
    },
    wrap(async (args) => api.news(args.country, args.impact), false),
  );

  // ---- trading tools (opt-in) -----------------------------------------------

  if (!config.allowTrading) return server;

  const tradeResult = (order: Order & { clientOrderId?: string }, action: string) => {
    const state = stateOf(order);
    const completed = isFilled(order);
    return {
      action,
      completed,
      state,
      stateMeaning: retcodeMeaning(state) ?? null,
      note: completed
        ? "Request completed."
        : "The broker did not complete the request (see state). Nothing to retry automatically: tell the user the reason.",
      order,
    };
  };

  server.registerTool(
    "place_order",
    {
      title: "Place order",
      description:
        "Sends ONE real order to the broker (market or pending). Confirm symbol, side and volume with the user first. " +
        "Never call again to retry after an error or unclear answer: check get_open_positions / get_pending_orders first.",
      inputSchema: {
        account_id: accountIdField,
        symbol: symbolField,
        operation: z.enum(OPERATIONS).describe("Buy/Sell = market; BuyLimit/SellLimit/BuyStop/SellStop = pending; *StopLimit = MT5 only"),
        volume: z.number().positive().describe("Volume in lots, e.g. 0.01"),
        price: z.number().positive().optional().describe("Order price, pending orders only"),
        stoploss: z.number().nonnegative().optional().describe("Stop loss as absolute price (0 = none)"),
        takeprofit: z.number().nonnegative().optional().describe("Take profit as absolute price (0 = none)"),
        slippage: z.number().int().nonnegative().optional().describe("Maximum deviation in points"),
        stop_limit_price: z.number().positive().optional().describe("Limit price for stop-limit orders (MT5)"),
        expiration: dateField("Pending order expiration (broker server time)").optional(),
        comment: z.string().max(31).optional().describe("Order comment"),
        expert_id: z.number().int().nonnegative().optional().describe("Magic number to tag the order"),
        client_order_id: z
          .string()
          .regex(/^[A-Za-z0-9_.:-]{1,64}$/)
          .optional()
          .describe("Idempotency id (generated when omitted). A new id for every new order."),
      },
      annotations: TRADE_ANNOTATIONS,
    },
    wrap(async (args) => {
      const order = await api.orderSend(args.symbol, args.operation, args.volume, {
        accountId: accountOf(args),
        price: args.price,
        stoploss: args.stoploss,
        takeprofit: args.takeprofit,
        slippage: args.slippage,
        stopLimitPrice: args.stop_limit_price,
        expiration: args.expiration ? toDate(args.expiration, "expiration") : undefined,
        comment: args.comment,
        expertId: args.expert_id,
        clientOrderId: args.client_order_id,
      });
      return tradeResult(order, "place_order");
    }, true),
  );

  server.registerTool(
    "modify_order",
    {
      title: "Modify order",
      description:
        "Changes SL/TP of a position, or price/SL/TP/expiration of a pending order. Omitted values are kept. Not de-duplicated: after an error, check the order before trying again.",
      inputSchema: {
        account_id: accountIdField,
        ticket: ticketField,
        stoploss: z.number().nonnegative().optional().describe("New stop loss (absolute price, 0 = remove)"),
        takeprofit: z.number().nonnegative().optional().describe("New take profit (absolute price, 0 = remove)"),
        price: z.number().positive().optional().describe("New price, pending orders only"),
        expiration: dateField("New expiration, pending orders only (broker server time)").optional(),
      },
      annotations: TRADE_ANNOTATIONS,
    },
    wrap(async (args) => {
      const order = await api.orderModify(args.ticket, {
        accountId: accountOf(args),
        stoploss: args.stoploss,
        takeprofit: args.takeprofit,
        price: args.price,
        expiration: args.expiration ? toDate(args.expiration, "expiration") : undefined,
      });
      return tradeResult(order, "modify_order");
    }, true),
  );

  server.registerTool(
    "close_position",
    {
      title: "Close position",
      description:
        "Closes an open position fully, or partially with `lots`. Not de-duplicated: after an error, check get_open_positions before trying again.",
      inputSchema: {
        account_id: accountIdField,
        ticket: ticketField,
        lots: z.number().positive().optional().describe("Lots to close (omit for a full close)"),
        slippage: z.number().int().nonnegative().optional().describe("Maximum deviation in points"),
      },
      annotations: TRADE_ANNOTATIONS,
    },
    wrap(async (args) => {
      const order = await api.orderClose(args.ticket, { accountId: accountOf(args), lots: args.lots, slippage: args.slippage });
      return tradeResult(order, "close_position");
    }, true),
  );

  server.registerTool(
    "delete_pending_order",
    {
      title: "Delete pending order",
      description: "Deletes a pending order. After an error, check get_pending_orders before trying again.",
      inputSchema: { account_id: accountIdField, ticket: ticketField },
      annotations: TRADE_ANNOTATIONS,
    },
    wrap(async (args) => {
      const order = await api.orderDelete(args.ticket, { accountId: accountOf(args) });
      return tradeResult(order, "delete_pending_order");
    }, true),
  );

  return server;
}
