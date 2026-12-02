export interface GeminiMcpConfigOptions {
  endpointUrl: string;
  token?: string;
  serverName?: string;
}

/**
 * Builds a Gemini CLI (`~/.gemini/settings.json`) `mcpServers` JSON snippet
 * using Streamable HTTP (`httpUrl`) and optional Bearer authentication.
 */
export function buildGeminiCliMcpConfig(options: GeminiMcpConfigOptions): string {
  const serverName = options.serverName?.trim() || "localbridge";
  const serverEntry: {
    httpUrl: string;
    headers?: Record<string, string>;
  } = {
    httpUrl: options.endpointUrl,
  };

  if (options.token?.trim()) {
    serverEntry.headers = {
      Authorization: `Bearer ${options.token.trim()}`,
    };
  }

  return JSON.stringify(
    {
      mcpServers: {
        [serverName]: serverEntry,
      },
    },
    null,
    2
  );
}
