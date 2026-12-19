// The renderer: the web app's WebGL pipeline, run by this server in a headless
// Chrome (or Edge) of its own, for the MCP tools that need pixels. The browser
// pipeline is the one source of truth for pixels (ARCHITECTURE.md), so the
// server borrows it rather than keeping a second renderer that could drift.
// Started on the first call that needs it, stopped once it has been idle for
// a while — as the worker's GPU host is — and with the server. Its profile
// lives in the cache directory, apart from the user's browser.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

import type { BrowserBridge } from "./mcp-bridge.js";
import { killTree } from "./process-tree.js";

const START_TIMEOUT_MS = 60_000;
const IDLE_MS = 5 * 60 * 1000;

export class RendererHost {
  private child: ChildProcess | null = null;
  private starting: Promise<void> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private log = "";

  constructor(private readonly bridge: BrowserBridge, private readonly opts: { webUrl: string; profileDir: string; browser?: string }) {}

  /** The renderer is up (started now if it was not). Every call that uses it calls this, which also keeps it alive. */
  async ensure(): Promise<void> {
    this.touch();
    if (this.bridge.hasRenderer()) return;
    this.starting ??= this.start().finally(() => { this.starting = null; });
    await this.starting;
  }

  /** Run `name` in the renderer, starting it first if it is not up. */
  async call(name: string, args: Record<string, unknown>) {
    await this.ensure();
    return this.bridge.call(name, args);
  }

  running(): boolean {
    return this.bridge.hasRenderer();
  }

  stop(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null) killTree(child.pid);
  }

  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.stop(), IDLE_MS);
    this.idleTimer.unref();
  }

  private async start(): Promise<void> {
    if (!this.child || this.child.exitCode !== null) {
      const browser = this.opts.browser ?? findBrowser();
      if (!browser) throw new Error("No Chrome or Edge found to render with. Install one, or point LLR_BROWSER at its executable.");
      const url = new URL(this.opts.webUrl);
      url.searchParams.set("renderer", "1");
      this.log = "";
      const child = spawn(browser, [
        "--headless=new",
        `--user-data-dir=${this.opts.profileDir}`,
        "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--mute-audio",
        // A background page is throttled; this one is the only thing that runs.
        "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows",
        // WebGL wherever the GPU cannot be had (a server, a VM): slow, but right.
        "--enable-unsafe-swiftshader",
        "--window-size=1600,1000",
        url.href,
      ], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
      child.stderr?.on("data", (chunk: Buffer) => { this.log = (this.log + chunk.toString()).slice(-4000); });
      this.child = child;
    }
    const child = this.child;
    await new Promise<void>((resolve, reject) => {
      const done = (error?: Error) => {
        clearTimeout(timer);
        this.bridge.off("renderer", onReady);
        child.off("exit", onExit);
        if (error) reject(error); else resolve();
      };
      const onReady = () => done();
      const onExit = (code: number | null) => done(new Error(`The renderer exited (${code}) before it was ready. ${this.log.trim().split("\n").slice(-5).join(" ")}`));
      const timer = setTimeout(() => {
        this.stop();
        done(new Error(`The renderer did not come up within ${START_TIMEOUT_MS / 1000} s — is the web app being served at ${this.opts.webUrl}? (pnpm dev serves it; LLR_WEB_URL says where)`));
      }, START_TIMEOUT_MS);
      this.bridge.on("renderer", onReady);
      child.on("exit", onExit);
    });
  }
}

/** A Chromium-based browser on this machine: LLR_BROWSER, else the usual install places. */
export function findBrowser(): string | null {
  const env = process.env.LLR_BROWSER;
  if (env) return existsSync(env) ? env : null;
  const candidates: string[] = [];
  if (process.platform === "win32") {
    for (const base of [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]) {
      if (!base) continue;
      candidates.push(join(base, "Google", "Chrome", "Application", "chrome.exe"));
      candidates.push(join(base, "Microsoft", "Edge", "Application", "msedge.exe"));
      candidates.push(join(base, "Chromium", "Application", "chrome.exe"));
    }
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    );
  } else {
    for (const dir of (process.env.PATH ?? "").split(delimiter)) {
      for (const name of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"]) candidates.push(join(dir, name));
    }
  }
  return candidates.find(p => existsSync(p)) ?? null;
}
