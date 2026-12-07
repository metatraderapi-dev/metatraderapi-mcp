/** Runtime configuration, read from environment variables only. */
export interface Config {
  /** API key (`mt5api_...`). Never logged, never returned. */
  apiKey: string;
  /** Default account id (UUID) used when a tool call does not pass `account_id`. */
  accountId?: string;
  /** When true, the trading tools are registered. Default false. */
  allowTrading: boolean;
  /** Override of the API base URL (tests, self-hosted proxies). Default: the SDK default. */
  baseUrl?: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const TRUE_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_VALUES = new Set(["", "0", "false", "no", "off"]);

function parseBool(name: string, raw: string | undefined): boolean {
  const v = (raw ?? "").trim().toLowerCase();
  if (TRUE_VALUES.has(v)) return true;
  if (FALSE_VALUES.has(v)) return false;
  throw new ConfigError(`${name} must be true or false`);
}

/** Reads MTAPI_KEY, MTAPI_ACCOUNT_ID, MTAPI_ALLOW_TRADING and MTAPI_BASE_URL. Error messages never contain the key. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const apiKey = env.MTAPI_KEY;
  if (!apiKey || apiKey.trim() === "") {
    throw new ConfigError("MTAPI_KEY is not set: create an API key in the dashboard at https://app.metatraderapi.net/ and pass it as MTAPI_KEY");
  }
  if (!/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new ConfigError("MTAPI_KEY contains whitespace or control characters: check how it was copied");
  }
  const accountId = env.MTAPI_ACCOUNT_ID?.trim() || undefined;
  const baseUrl = env.MTAPI_BASE_URL?.trim() || undefined;
  return {
    apiKey,
    accountId,
    allowTrading: parseBool("MTAPI_ALLOW_TRADING", env.MTAPI_ALLOW_TRADING),
    baseUrl,
  };
}
