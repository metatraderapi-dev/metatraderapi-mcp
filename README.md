# MetaTrader API MCP server (metatraderapi-mcp)

<!-- mcp-name: io.github.metatraderapi-dev/metatraderapi-mcp -->

An [MCP](https://modelcontextprotocol.io) server for [MetaTrader API](https://www.metatraderapi.net/mt5-api/): lets Claude, Cursor and other MCP clients read your MT4 and MT5 accounts (balance, positions, pending orders, history, quotes, candles, symbol parameters, margin, economic calendar) through the hosted REST API. Trading tools are **off by default** and must be switched on explicitly.

Built on the official Node SDK [`metatraderapi`](https://www.npmjs.com/package/metatraderapi). Runs locally over stdio; your key stays on your machine and is only sent to `api.metatraderapi.net`.

- API docs: https://app.metatraderapi.net/docs
- Product page: https://www.metatraderapi.net/mt5-api/

## What you need

- Node.js 18 or newer.
- An **API key** (`mt5api_...`) and, optionally, the **account id** (UUID) of the account you want as default. Both are in the dashboard at https://app.metatraderapi.net/.

## Configuration

| Variable | Required | Meaning |
|---|---|---|
| `MTAPI_KEY` | yes | API key, sent as the `x-api-key` header. Never logged, never returned by a tool. |
| `MTAPI_ACCOUNT_ID` | no | Default account id. Without it, pass `account_id` to each tool (`list_connections` shows your ids). |
| `MTAPI_ALLOW_TRADING` | no | `true` registers the trading tools. Default `false`: read-only. |

## Install

### Claude Desktop

Edit `claude_desktop_config.json` (Settings, Developer, Edit Config):

```json
{
  "mcpServers": {
    "metatraderapi": {
      "command": "npx",
      "args": ["-y", "metatraderapi-mcp"],
      "env": {
        "MTAPI_KEY": "mt5api_your_key_here",
        "MTAPI_ACCOUNT_ID": "your-account-uuid"
      }
    }
  }
}
```

Restart Claude Desktop.

### Claude Code

```bash
claude mcp add metatraderapi \
  --env MTAPI_KEY=mt5api_your_key_here \
  --env MTAPI_ACCOUNT_ID=your-account-uuid \
  -- npx -y metatraderapi-mcp
```

Or in a project `.mcp.json` (keep real keys out of version control; `${VAR}` is expanded from your shell):

```json
{
  "mcpServers": {
    "metatraderapi": {
      "command": "npx",
      "args": ["-y", "metatraderapi-mcp"],
      "env": { "MTAPI_KEY": "${MTAPI_KEY}", "MTAPI_ACCOUNT_ID": "${MTAPI_ACCOUNT_ID}" }
    }
  }
}
```

### Cursor

`~/.cursor/mcp.json` (global) or `.cursor/mcp.json` (project):

```json
{
  "mcpServers": {
    "metatraderapi": {
      "command": "npx",
      "args": ["-y", "metatraderapi-mcp"],
      "env": {
        "MTAPI_KEY": "mt5api_your_key_here",
        "MTAPI_ACCOUNT_ID": "your-account-uuid"
      }
    }
  }
}
```

To enable trading, add `"MTAPI_ALLOW_TRADING": "true"` to `env` (read the safety notes first).

## Tools

Read-only (always available, annotated `readOnlyHint: true`):

| Tool | What it returns |
|---|---|
| `check_connection` | Whether key, account id and the account's API connection work, and whether the account is connected to its broker |
| `list_connections` | Your accounts (seats) with status, platform, broker server and login; or one account |
| `get_account_summary` | Balance, equity, margin, free margin, margin level, leverage, currency, `synced` |
| `get_open_positions` | Open Buy/Sell positions (optional symbol filter) |
| `get_pending_orders` | Pending limit/stop/stop-limit orders (optional symbol filter) |
| `get_order_history` | Closed trades between two dates (capped by `limit`, default 200) |
| `list_symbols` | The broker's symbol names (optional substring search) |
| `get_quotes` | Bid/ask for 1 to 50 symbols |
| `get_symbol_params` | Digits, contract size, stops level, min/max volume, volume step, swaps |
| `get_price_history` | OHLC candles by `from`/`to` or by number of `bars` (capped by `limit`, default 500) |
| `get_required_margin` | Margin an order would need, in the account currency |
| `get_economic_calendar` | This week's economic events, filter by country and impact |

Trading (only with `MTAPI_ALLOW_TRADING=true`, annotated `destructiveHint: true`):

| Tool | What it does |
|---|---|
| `place_order` | Sends one market or pending order (with an idempotency `clientOrderId`) |
| `modify_order` | Changes SL/TP, or price/expiration of a pending order |
| `close_position` | Closes a position fully or partially |
| `delete_pending_order` | Deletes a pending order |

Every account tool takes an optional `account_id`, so one server can work with several accounts of the same key.

## Safety notes

- **Read-only by default.** Without `MTAPI_ALLOW_TRADING=true` the trading tools do not exist, so a model cannot call them.
- **Real orders.** With trading on, orders go to your broker for real. Use a broker demo account first and keep your MCP client's tool-approval prompts on for the trading tools.
- **Never retried blindly.** A trade that fails with a timeout, a lost connection or a server error *may have been executed*. The server says so, tells the model not to retry and to check `get_open_positions` / `get_pending_orders` first. The SDK only retries a trade automatically when the API proves the request was never sent.
- **HTTP 200 is not "filled".** Trade results report `completed` (`state === 10009`) and the broker's reason (`stateMeaning`) when it refused.
- **Keys.** The key is read from the environment only, sent only as the `x-api-key` header to the API, and removed from every tool result and error text. Prefer a read-only key when you do not need trading.
- **Symbols differ per broker** (`EURUSD`, `EURUSD.m`, `XAUUSDm`): the model is told to resolve names with `list_symbols`.

## Development

```bash
npm install
npm test               # builds, then runs the unit tests (mocked HTTP) and the stdio end-to-end test
npm run typecheck
```

To develop against a local checkout of the SDK, link it:

```bash
(cd ../metatraderapi-node && npm install && npm run build && npm link)
npm link metatraderapi
```

`MTAPI_BASE_URL` overrides the API base URL (used by the end-to-end test against a local mock server).

## License

MIT, copyright metatraderapi.net. See [LICENSE](LICENSE).
