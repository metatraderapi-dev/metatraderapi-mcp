import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Config } from "../src/config.js";
import { createServer } from "../src/server.js";

/** A fake key used only by the tests. */
export const TEST_KEY = "mt5api_TESTKEY0000000000000000000000";
export const ACCOUNT = "11111111-2222-3333-4444-555555555555";
export const OTHER_ACCOUNT = "99999999-8888-7777-6666-555555555555";

export interface Recorded {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
}

export type Reply = { status?: number; body: unknown; headers?: Record<string, string> } | ((req: Recorded) => { status?: number; body: unknown; headers?: Record<string, string> });

/** A fetch that answers from a route table keyed by path, and records every request. */
export function mockFetch(routes: Record<string, Reply | Reply[]>) {
  const calls: Recorded[] = [];
  const counters = new Map<string, number>();
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    new Headers(init?.headers as HeadersInit).forEach((v, k) => (headers[k] = v));
    const rec: Recorded = { method: init?.method ?? "GET", path: url.pathname, query: url.searchParams, headers };
    calls.push(rec);
    const route = routes[url.pathname];
    if (!route) return new Response(JSON.stringify({ error: "not mocked" }), { status: 404 });
    let reply: Reply;
    if (Array.isArray(route)) {
      const n = counters.get(url.pathname) ?? 0;
      counters.set(url.pathname, n + 1);
      reply = route[Math.min(n, route.length - 1)]!;
    } else reply = route;
    const r = typeof reply === "function" ? reply(rec) : reply;
    const body = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    return new Response(body, { status: r.status ?? 200, headers: { "content-type": "application/json", ...(r.headers ?? {}) } });
  }) as typeof fetch;
  return { fetch: fetchImpl, calls };
}

export async function connect(config: Partial<Config>, fetchImpl: typeof fetch) {
  const server = createServer(
    { apiKey: TEST_KEY, allowTrading: false, accountId: ACCOUNT, ...config },
    { fetch: fetchImpl, sleep: async () => {} },
  );
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return {
    client,
    async call(name: string, args: Record<string, unknown> = {}) {
      const res = (await client.callTool({ name, arguments: args })) as CallToolResult;
      const text = res.content.map((c) => (c.type === "text" ? c.text : "")).join("");
      let json: any = undefined;
      try {
        json = JSON.parse(text);
      } catch {
        /* error text */
      }
      return { res, text, json, isError: res.isError === true };
    },
    close: () => client.close(),
  };
}
