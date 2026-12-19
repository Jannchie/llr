// The server's line to the browser pages it works with. Two kinds hold an SSE
// stream open on GET /mcp/bridge:
//
// * the renderer — a headless page this server starts itself (renderer-host.ts)
//   that runs the web app's WebGL pipeline for the tools that need pixels:
//   a call goes down the stream as an event, its answer comes back on
//   POST /mcp/bridge/result, and a file it produced (an export's JPEG) on
//   PUT /mcp/bridge/blob/<call id>, so it never travels as base64 in JSON;
// * the user's own tabs, which run nothing for MCP: they are told when an edit
//   or the library changed under them, and asked to save what they have not
//   yet before the server changes an edit they hold.
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";

import type { McpContent, McpToolResult } from "./mcp.js";

// A full-resolution decode and export render of a large RAW can take a while;
// past this, the page is assumed to be stuck.
const CALL_TIMEOUT_MS = 4 * 60 * 1000;
// The most a blob a call uploads may be: a full-size P3 JPEG at quality 100.
export const BRIDGE_BLOB_LIMIT = 256 * 1024 * 1024;

export type TabRole = "user" | "renderer";
type Tab = { id: string; role: TabRole; response: ServerResponse; openPhoto: string | null; lastActive: number };
type Pending = {
  tab: string;
  resolve: (r: McpToolResult) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  blob?: Buffer;
};

export class BrowserBridge extends EventEmitter {
  private readonly tabs = new Map<string, Tab>();
  private readonly pending = new Map<string, Pending>();

  /** A page's event stream. It lasts until the page goes away. */
  open(id: string, role: TabRole, response: ServerResponse): void {
    this.tabs.get(id)?.response.end();
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    response.write(": connected\n\n");
    const tab: Tab = { id, role, response, openPhoto: null, lastActive: Date.now() };
    this.tabs.set(id, tab);
    // An idle proxy or the server's own socket timeout would otherwise cut it.
    const heartbeat = setInterval(() => { if (!response.writableEnded) response.write(": ping\n\n"); }, 15_000);
    response.on("close", () => {
      clearInterval(heartbeat);
      if (this.tabs.get(id) !== tab) return;
      this.tabs.delete(id);
      for (const [callId, p] of this.pending) {
        if (p.tab !== id) continue;
        this.settle(callId);
        p.reject(new Error("The page running this call went away"));
      }
    });
    if (role === "renderer") this.emit("renderer");
  }

  /** A user's tab says which photo it has open, and whether it is the one in use. */
  update(id: string, state: { openPhoto?: string | null; active?: boolean }): boolean {
    const tab = this.tabs.get(id);
    if (!tab) return false;
    if (state.openPhoto !== undefined) tab.openPhoto = state.openPhoto;
    if (state.active) tab.lastActive = Date.now();
    return true;
  }

  hasRenderer(): boolean {
    return [...this.tabs.values()].some(t => t.role === "renderer");
  }

  userTabs(): number {
    return [...this.tabs.values()].filter(t => t.role === "user").length;
  }

  /** The photo open in the user's tab used last, if any. */
  openPhoto(): string | null {
    let best: Tab | undefined;
    for (const t of this.tabs.values()) if (t.role === "user" && t.openPhoto && (!best || t.lastActive > best.lastActive)) best = t;
    return best?.openPhoto ?? null;
  }

  /** Tell the user's tabs something changed underneath them. */
  broadcast(event: Record<string, unknown>): void {
    for (const tab of this.tabs.values()) if (tab.role === "user") send(tab.response, event);
  }

  /** Run `name` in the renderer. `blob`: a file the call uploaded, handed back with the result. */
  call(name: string, args: Record<string, unknown>): Promise<McpToolResult & { blob?: Buffer }> {
    let renderer: Tab | undefined;
    for (const t of this.tabs.values()) if (t.role === "renderer") renderer = t;
    if (!renderer) return Promise.reject(new Error("The renderer is not running"));
    return this.callTab(renderer, name, args, CALL_TIMEOUT_MS);
  }

  /** Ask every user tab that has `photo` open to run `name`; settles once all answered or `timeoutMs` passed. */
  async callHolders(photo: string, name: string, args: Record<string, unknown>, timeoutMs: number): Promise<void> {
    const holders = [...this.tabs.values()].filter(t => t.role === "user" && t.openPhoto === photo);
    await Promise.allSettled(holders.map(t => this.callTab(t, name, args, timeoutMs)));
  }

  /** The page's answer to a call. False: no such call is waiting (timed out, or never was). */
  result(tab: string, callId: string, content: McpContent[] | undefined, error: string | undefined): boolean {
    const p = this.pending.get(callId);
    if (!p || p.tab !== tab) return false;
    this.settle(callId);
    if (error !== undefined) p.reject(new Error(error));
    else p.resolve({ content: (content ?? []).filter(isContent) });
    return true;
  }

  /** A file the call produced, ahead of its result. */
  blob(tab: string, callId: string, data: Buffer): boolean {
    const p = this.pending.get(callId);
    if (!p || p.tab !== tab) return false;
    p.blob = data;
    return true;
  }

  private callTab(tab: Tab, name: string, args: Record<string, unknown>, timeoutMs: number): Promise<McpToolResult & { blob?: Buffer }> {
    const callId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(callId)) return;
        this.settle(callId);
        reject(new Error(`${name} did not finish within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      const entry: Pending = {
        tab: tab.id, timer, reject,
        resolve: r => resolve(entry.blob ? { ...r, blob: entry.blob } : r),
      };
      this.pending.set(callId, entry);
      send(tab.response, { type: "call", id: callId, name, args });
    });
  }

  private settle(callId: string): void {
    const p = this.pending.get(callId);
    if (p) clearTimeout(p.timer);
    this.pending.delete(callId);
  }
}

function send(response: ServerResponse, data: unknown): void {
  if (!response.writableEnded) response.write(`data: ${JSON.stringify(data)}\n\n`);
}

function isContent(v: unknown): v is McpContent {
  const c = v as McpContent | null;
  return !!c && ((c.type === "text" && typeof c.text === "string")
    || (c.type === "image" && typeof c.data === "string" && typeof c.mimeType === "string"));
}
