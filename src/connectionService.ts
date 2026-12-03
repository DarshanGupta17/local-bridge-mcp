import * as vscode from "vscode";
import { Logger } from "./logger.js";
import type { McpHttpServerHandle } from "./mcp/server.js";
import { resolveNgrokStaticDomain, staticDomainSource } from "./ngrok/config.js";
import { ngrokAuthtokenSource, resolveNgrokAuthtokenSecure } from "./ngrok/secrets.js";
import type { NgrokTunnelHandle } from "./ngrok/tunnel.js";
import type { PublicTunnelHandle, PublicTunnelProvider } from "./tunnel/types.js";
import { workspaceFolderName } from "./workspace/filesystem.js";
import { StatusBarController } from "./ui/statusBar.js";
import { ConnectorPanel, type ConnectorPanelState, type PanelViewStep } from "./ui/connectorPanel.js";
import type { AppServices } from "./core/appServices.js";
import type { ToolPermissionStore } from "./security/toolPermissions.js";
import { appendTokenToMcpUrl } from "./auth/authenticationManager.js";
import { buildGeminiCliMcpConfig } from "./mcp/geminiConfig.js";

const SETUP_DOCS_URL =
  "https://ngrok.com/docs/guides/other-guides/using-ngrok-with-vs-code/#install-ngrok";

export type ConnectionMode = "public" | "local";

export class ConnectionService {
  private readonly log: Logger;
  private readonly statusBar: StatusBarController;
  private readonly panel: ConnectorPanel;
  private readonly context: vscode.ExtensionContext;
  private readonly services: AppServices;

  private mcp: McpHttpServerHandle | undefined;
  private tunnel: PublicTunnelHandle | undefined;
  private connectorUrl: string | undefined;
  private localConnectorUrl: string | undefined;
  private connectionMode: ConnectionMode | undefined;
  private publicProvider: PublicTunnelProvider | undefined;
  private lastError: string | undefined;
  private lastWarning: string | undefined;
  private starting = false;
  private turboModeOverride: boolean | undefined;

  constructor(
    context: vscode.ExtensionContext,
    services: AppServices,
    statusBar: StatusBarController,
    panel: ConnectorPanel
  ) {
    this.context = context;
    this.services = services;
    this.log = new Logger("LocalBridge");
    this.statusBar = statusBar;
    this.panel = panel;
    context.subscriptions.push(this.log);
  }

  getPublicConnectorUrl(): string | undefined {
    return this.connectorUrl;
  }

  getLocalConnectorUrl(): string | undefined {
    return this.localConnectorUrl;
  }

  getToolPermissionStore(): ToolPermissionStore {
    return this.services.toolPermissions;
  }

  getEditHistoryStore() {
    return this.services.editHistory;
  }

  getPanelState(): ConnectorPanelState {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const workspaceName =
      folders.length === 0
        ? "(no workspace)"
        : folders.map((f) => workspaceFolderName(f.uri.fsPath)).join(", ");
    return {
      workspaceName,
      mcpRunning: Boolean(this.mcp),
      publicUrl: this.connectorUrl,
      localPort: this.mcp?.port,
      connectionMode: this.connectionMode,
      publicProvider: this.publicProvider,
      turboMode: this.isTurboMode(),
      lastEditedFile: this.services.editHistory.peekLatest()?.path,
      undoableEditCount: this.services.editHistory.size,
      warning: this.lastWarning,
      error: this.lastError,
    };
  }

  async undoLastEdit(): Promise<void> {
    const snap = this.services.editHistory.popLatest();
    if (!snap) {
      vscode.window.showInformationMessage("No recent AI edits to undo.");
      return;
    }

    try {
      const resolved = await this.services.security.resolvePath(snap.path);
      if (snap.existed && snap.previousContent !== null) {
        await resolved.fs.writeFileAtomic(resolved.relativePath, snap.previousContent, {});
        vscode.window.showInformationMessage(`Reverted ${resolved.displayPath} (from ${snap.tool}).`);
      } else if (await resolved.fs.fileExists(resolved.relativePath)) {
        await resolved.fs.deleteFile(resolved.relativePath);
        vscode.window.showInformationMessage(
          `Removed newly created ${resolved.displayPath} (from ${snap.tool}).`
        );
      } else {
        vscode.window.showInformationMessage(`Nothing to revert for ${resolved.displayPath}.`);
      }
      this.panel.update();
    } catch (err: unknown) {
      this.services.editHistory.record(snap);
      const message = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`Undo failed: ${message}`);
    }
  }

  isTurboMode(): boolean {
    if (this.turboModeOverride !== undefined) {
      return this.turboModeOverride;
    }
    return vscode.workspace.getConfiguration("localbridge").get<boolean>("turboMode", false);
  }

  async toggleTurboMode(): Promise<boolean> {
    const next = !this.isTurboMode();
    this.turboModeOverride = next;
    try {
      await vscode.workspace
        .getConfiguration("localbridge")
        .update("turboMode", next, vscode.ConfigurationTarget.Global);
    } catch (err: unknown) {
      this.log.error(`Failed to persist turboMode setting: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.log.info(`Turbo Mode ${next ? "ENABLED" : "DISABLED"}`);
    this.panel.update();
    if (next) {
      vscode.window.showInformationMessage(
        "LocalBridge Turbo Mode ENABLED — Gemini, Claude, and ChatGPT operations will run without approval prompts."
      );
    } else {
      vscode.window.showInformationMessage(
        "LocalBridge Turbo Mode disabled — normal approval prompts restored."
      );
    }
    return next;
  }

  showConnectorPanel(step?: PanelViewStep): void {
    this.panel.show(this.context, this, step);
  }

  async openLocalConnector(): Promise<void> {
    const url = this.localConnectorUrl ?? this.connectorUrl;
    if (!url) {
      vscode.window.showWarningMessage("LocalBridge is not running. Start LocalBridge first.");
      return;
    }
    await vscode.env.openExternal(vscode.Uri.parse(url));
  }

  async start(): Promise<void> {
    if (this.starting) {
      return;
    }

    const folders = vscode.workspace.workspaceFolders;
    if (!folders?.length) {
      this.lastError = "LocalBridge requires an opened folder/workspace.";
      vscode.window.showErrorMessage(this.lastError);
      this.statusBar.setStatus("error", this.lastError);
      return;
    }

    this.starting = true;
    this.lastError = undefined;
    this.lastWarning = undefined;
    this.statusBar.setStatus("connecting");
    this.log.show(true);

    try {
      await this.stopInternal();
      this.services.refreshConfig();
      await this.services.auth.ensureToken();
      await this.services.bindWorkspace(folders);

      const config = vscode.workspace.getConfiguration("localbridge");
      const publicEnabled = config.get<boolean>("ngrok.enabled", false);
      const publicProvider = config.get<PublicTunnelProvider>("public.provider", "ngrok");
      const authtoken = await resolveNgrokAuthtokenSecure(
        this.context,
        config.get<string>("ngrok.authtoken", "")
      );

      this.log.info("LocalBridge starting…");
      if (publicEnabled) {
        this.log.info(`Public HTTPS tunnel: ${publicProvider}`);
      }
      if (publicProvider === "ngrok" && authtoken) {
        this.log.info(`ngrok authtoken: configured (${ngrokAuthtokenSource(this.context, config)})`);
      } else if (publicProvider === "ngrok") {
        this.log.info("ngrok authtoken: not set");
      }

      const preferredPort = config.get<number>("mcp.port", 0);

      const requireAuth = config.get<boolean>("mcp.requireAuth", true);

      const { startMcpHttpServer } = await import("./mcp/server.js");
      this.mcp = await startMcpHttpServer({
        services: this.services,
        log: this.log,
        preferredPort,
        auth: this.services.auth,
        requireAuth,
      });
      this.localConnectorUrl = `http://127.0.0.1:${this.mcp.port}/mcp`;
      this.log.info(`Local MCP connector: ${this.localConnectorUrl}`);

      let usedPublicTunnel = false;
      if (publicEnabled) {
        if (publicProvider === "cloudflare") {
          const cloudflaredPath = config.get<string>("cloudflared.path", "");
          try {
            const { startCloudflareQuickTunnel } = await import("./cloudflare/quickTunnel.js");
            this.tunnel = await startCloudflareQuickTunnel(this.mcp.port, this.log, cloudflaredPath);
            this.connectorUrl = this.tunnel.connectorUrl;
            this.connectionMode = "public";
            this.publicProvider = "cloudflare";
            usedPublicTunnel = true;
            this.log.info(
              "Cloudflare quick tunnel: development/testing only (200 concurrent request limit; SSE not supported)."
            );
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            this.lastWarning = `Cloudflare quick tunnel failed: ${message}. Using localhost MCP URL.`;
            this.log.error(this.lastWarning);
          }
        } else if (authtoken) {
          const staticDomain = resolveNgrokStaticDomain(config.get<string>("ngrok.domain", ""));
          if (staticDomain) {
            this.log.info(`Static domain: configured (${staticDomainSource(config)}) → ${staticDomain}`);
          }

          try {
            const { startNgrokTunnel } = await import("./ngrok/tunnel.js");
            this.tunnel = await startNgrokTunnel(
              this.mcp.port,
              { authtoken, staticDomain },
              this.log
            );
            this.connectorUrl = this.tunnel.connectorUrl;
            this.connectionMode = "public";
            this.publicProvider = "ngrok";
            usedPublicTunnel = true;

            const ngrokTunnel = this.tunnel as NgrokTunnelHandle;
            if (staticDomain && ngrokTunnel.domainMode === "ephemeral") {
              this.lastWarning =
                `Could not bind ngrok static domain "${staticDomain}". Using ephemeral URL instead.`;
              this.log.info(this.lastWarning);
            }
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            this.lastWarning = `ngrok failed: ${message}. Using localhost MCP URL.`;
            this.log.error(this.lastWarning);
          }
        } else {
          this.lastWarning =
            "ngrok authtoken not found. MCP is available on localhost only. " +
            "Use LocalBridge: Configure ngrok, or choose Cloudflare quick tunnel in connection setup.";
          this.log.info(this.lastWarning);
        }
      }

      if (!usedPublicTunnel) {
        this.connectorUrl = this.localConnectorUrl;
        this.connectionMode = "local";
        this.publicProvider = undefined;
      }

      this.applyConnectedUi(usedPublicTunnel);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.lastError = message;
      this.log.error(message);
      await this.stopInternal();
      this.statusBar.setStatus("error", message);
      this.panel.update();
      vscode.window.showErrorMessage(`LocalBridge failed to start: ${message}`);
    } finally {
      this.starting = false;
    }
  }

  private applyConnectedUi(publicTunnel: boolean): void {
    const url = this.connectorUrl!;
    if (publicTunnel) {
      this.statusBar.setStatus("connected", url);
    } else {
      this.statusBar.setStatus("local", url);
    }
    this.panel.update();

    const headline = publicTunnel
      ? `LocalBridge connected (public): ${url}`
      : `LocalBridge running locally: ${url}`;

    const actions = publicTunnel
      ? ["Copy URL", "Show panel", "Open local URL"]
      : ["Copy URL", "Show panel", "Open in browser", "ngrok setup"];

    vscode.window.showInformationMessage(headline, ...actions).then((choice) => {
      if (choice === "Copy URL") {
        void this.copyConnectorUrl();
      } else if (choice === "Show panel") {
        this.showConnectorPanel();
      } else if (choice === "Open in browser" || choice === "Open local URL") {
        void this.openLocalConnector();
      } else if (choice === "ngrok setup") {
        void vscode.env.openExternal(vscode.Uri.parse(SETUP_DOCS_URL));
      }
    });

    if (this.lastWarning) {
      vscode.window.showWarningMessage(this.lastWarning, "Open ngrok docs").then((c) => {
        if (c === "Open ngrok docs") {
          void vscode.env.openExternal(vscode.Uri.parse(SETUP_DOCS_URL));
        }
      });
    }
  }

  async stop(): Promise<void> {
    await this.stopInternal();
    this.connectorUrl = undefined;
    this.localConnectorUrl = undefined;
    this.connectionMode = undefined;
    this.publicProvider = undefined;
    this.lastError = undefined;
    this.lastWarning = undefined;
    this.statusBar.setStatus("stopped");
    this.panel.update();
    this.log.info("LocalBridge stopped by user");
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  async copyConnectorUrl(): Promise<void> {
    if (!this.connectorUrl) {
      vscode.window.showWarningMessage("LocalBridge is not connected. Start LocalBridge first.");
      return;
    }
    await vscode.env.clipboard.writeText(this.connectorUrl);
    vscode.window.showInformationMessage("LocalBridge connector URL copied to clipboard.");
  }

  /** Full MCP URL with access_token query param (for Claude and other URL-only connectors). */
  async copyAuthenticatedConnectorUrl(): Promise<void> {
    if (!this.connectorUrl) {
      vscode.window.showWarningMessage("LocalBridge is not connected. Start LocalBridge first.");
      return;
    }
    const token = await this.services.auth.getToken();
    if (!token) {
      vscode.window.showWarningMessage("LocalBridge authentication token is not available.");
      return;
    }
    const authedUrl = appendTokenToMcpUrl(this.connectorUrl, token);
    await vscode.env.clipboard.writeText(authedUrl);
    vscode.window.showInformationMessage(
      "Authenticated connector URL copied to clipboard."
    );
  }

  /** Copies a ready-to-paste Gemini CLI (`~/.gemini/settings.json`) MCP config snippet. */
  async copyGeminiConfig(): Promise<void> {
    if (!this.connectorUrl) {
      vscode.window.showWarningMessage("LocalBridge is not connected. Start LocalBridge first.");
      return;
    }

    const requireAuth = vscode.workspace
      .getConfiguration("localbridge")
      .get<boolean>("mcp.requireAuth", true);
    let token: string | undefined;

    if (requireAuth) {
      token = await this.services.auth.getToken();
      if (!token) {
        vscode.window.showWarningMessage("LocalBridge authentication token is not available.");
        return;
      }
    }

    const configJson = buildGeminiCliMcpConfig({
      endpointUrl: this.connectorUrl,
      token,
    });
    await vscode.env.clipboard.writeText(configJson);
    vscode.window.showInformationMessage(
      "Gemini CLI MCP config copied to clipboard. Paste into ~/.gemini/settings.json."
    );
  }

  async dispose(): Promise<void> {
    await this.stopInternal();
  }

  private async stopInternal(): Promise<void> {
    this.services.disposeExecution();
    if (this.tunnel) {
      await this.tunnel.stop();
      this.tunnel = undefined;
    }
    if (this.mcp) {
      await this.mcp.stop();
      this.mcp = undefined;
    }
  }
}
