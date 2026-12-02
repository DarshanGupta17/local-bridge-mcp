/**
 * Test 2b: Cloudflare quick tunnel via production startCloudflareQuickTunnel.
 */
import * as http from "node:http";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { createCiLogger } from "./logger.mjs";
import { fetchWithRetries, isDnsProbeFailure, waitForPublicDns } from "./http-probe.mjs";
import { fail, withTimeout, skip } from "./skip.mjs";

console.log("=== Test 2b: Cloudflare quick tunnel ===");

const require = createRequire(import.meta.url);

async function resolveCloudflaredBin() {
  try {
    const { bin, install, CLOUDFLARED_VERSION } = require("cloudflared/lib/lib.js");
    const fs = require("node:fs");
    if (!fs.existsSync(bin)) {
      console.log("[CI] Installing cloudflared binary via npm cloudflared package…");
      await install(bin, CLOUDFLARED_VERSION);
    }
    return bin;
  } catch {
    return "cloudflared";
  }
}

const cloudflaredPath = await resolveCloudflaredBin();
const check = spawnSync(cloudflaredPath, ["--version"], { encoding: "utf8", timeout: 15_000 });
if (check.status !== 0) {
  skip(
    "Cloudflare quick tunnel — cloudflared binary not available on this runner (install failed or blocked)."
  );
}

const log = createCiLogger();
const server = http.createServer((_req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("localbridge-ci-ok");
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const localPort = server.address().port;

let tunnel;
try {
  const { startCloudflareQuickTunnel } = await import("../../src/cloudflare/quickTunnel.ts");
  tunnel = await withTimeout(
    startCloudflareQuickTunnel(localPort, log, cloudflaredPath),
    120_000,
    "Cloudflare quick tunnel start"
  );

  const url = tunnel.connectorUrl.replace(/\/mcp$/, "");
  const publicHost = new URL(url).hostname;
  const isDarwinCi = process.env.CI === "true" && process.platform === "darwin";

  await withTimeout(
    waitForPublicDns(publicHost, {
      attempts: isDarwinCi ? 48 : 24,
      intervalMs: isDarwinCi ? 5000 : 3000,
    }),
    isDarwinCi ? 300_000 : 120_000,
    "trycloudflare DNS propagation"
  );

  await withTimeout(
    fetchWithRetries(url, {
      attempts: isDarwinCi ? 24 : 16,
      intervalMs: isDarwinCi ? 5000 : 3000,
      requestTimeoutMs: 30_000,
      fetchInit: {
        headers: { "User-Agent": "LocalBridge-CI/1.0 (+https://github.com/Darshangupta/local-bridge-mcp)" },
      },
      isOk: (res) => res.status < 500,
    }),
    isDarwinCi ? 300_000 : 240_000,
    "trycloudflare HTTPS probe"
  );

  console.log("Cloudflare quick tunnel reachable");
  await tunnel.stop();
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  if (
    /network|timed out|ETIMEDOUT|ECONNRESET/i.test(msg) ||
    isDnsProbeFailure(msg)
  ) {
    skip(`Cloudflare quick tunnel unavailable on runner: ${msg}`);
  }
  fail(`Cloudflare tunnel test failed: ${msg}`);
} finally {
  await new Promise((resolve) => server.close(resolve));
}

console.log("Cloudflare quick tunnel test OK");
