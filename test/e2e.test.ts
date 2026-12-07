import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { READ_TOOLS, TRADE_TOOLS } from "../src/server.js";
import { ACCOUNT, TEST_KEY } from "./helpers.js";

// Spawns the built CLI (dist/cli.js, built by `pretest`) over stdio, like an MCP client does.
const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

let http: Server;
let baseUrl: string;
const seenKeys: string[] = [];

beforeAll(async () => {
  http = createHttpServer((req, res) => {
    seenKeys.push(String(req.headers["x-api-key"]));
    res.setHeader("content-type", "application/json");
    if (req.url?.startsWith("/AccountSummary")) res.end(JSON.stringify({ balance: 1234.5, equity: 1240, currency: "USD", synced: true }));
    else {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    }
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => http.close(() => r())));

async function spawn(env: Record<string, string>) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI],
    env: { ...getDefaultEnvironment(), MTAPI_KEY: TEST_KEY, MTAPI_ACCOUNT_ID: ACCOUNT, MTAPI_BASE_URL: baseUrl, ...env },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (d) => (stderr += String(d)));
  const client = new Client({ name: "e2e", version: "0.0.0" });
  await client.connect(transport);
  return { client, stderr: () => stderr };
}

describe("stdio end-to-end", () => {
  it("lists the read tools and calls one; the key never appears on stderr", async () => {
    const { client, stderr } = await spawn({});
    expect(client.getServerVersion()?.name).toBe("metatraderapi-mcp");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...READ_TOOLS].sort());
    const res = await client.callTool({ name: "get_account_summary", arguments: {} });
    const text = (res.content as Array<{ type: string; text: string }>)[0]!.text;
    expect(JSON.parse(text)).toMatchObject({ balance: 1234.5 });
    expect(seenKeys).toContain(TEST_KEY);
    await client.close();
    expect(stderr()).toContain("trading disabled");
    expect(stderr()).not.toContain(TEST_KEY);
  });

  it("lists the trading tools when MTAPI_ALLOW_TRADING=true", async () => {
    const { client } = await spawn({ MTAPI_ALLOW_TRADING: "true" });
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...READ_TOOLS, ...TRADE_TOOLS].sort());
    await client.close();
  });
});
