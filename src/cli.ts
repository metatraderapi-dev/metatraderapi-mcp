#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigError, loadConfig } from "./config.js";
import { SERVER_NAME, SERVER_VERSION, createServer } from "./server.js";

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    // stdout belongs to the MCP protocol: diagnostics go to stderr, never with the key
    process.stderr.write(`${SERVER_NAME}: ${err instanceof ConfigError ? err.message : "invalid configuration"}\n`);
    process.exit(1);
  }
  const server = createServer(config);
  await server.connect(new StdioServerTransport());
  process.stderr.write(
    `${SERVER_NAME} ${SERVER_VERSION} running on stdio (trading ${config.allowTrading ? "ENABLED" : "disabled"}` +
      `${config.accountId ? ", default account set" : ""})\n`,
  );
}

main().catch((err) => {
  process.stderr.write(`${SERVER_NAME}: fatal: ${err instanceof Error ? err.name : "error"}\n`);
  process.exit(1);
});
