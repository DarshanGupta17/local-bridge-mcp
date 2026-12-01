import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildGeminiCliMcpConfig } from "./geminiConfig.js";

describe("buildGeminiCliMcpConfig", () => {
  it("includes httpUrl and Authorization Bearer header when token is provided", () => {
    const raw = buildGeminiCliMcpConfig({
      endpointUrl: "http://127.0.0.1:41234/mcp",
      token: "local_abc123",
    });
    const parsed = JSON.parse(raw);
    assert.deepEqual(parsed, {
      mcpServers: {
        localbridge: {
          httpUrl: "http://127.0.0.1:41234/mcp",
          headers: {
            Authorization: "Bearer local_abc123",
          },
        },
      },
    });
  });

  it("omits headers when no token is provided", () => {
    const raw = buildGeminiCliMcpConfig({
      endpointUrl: "http://127.0.0.1:41234/mcp",
    });
    const parsed = JSON.parse(raw);
    assert.deepEqual(parsed, {
      mcpServers: {
        localbridge: {
          httpUrl: "http://127.0.0.1:41234/mcp",
        },
      },
    });
  });
});
