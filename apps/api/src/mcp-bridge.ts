// The MCP tools that need the editor itself — rendering, reading and changing
// an edit, exporting — run in an open LLR tab, the way the assistant's tools
// do (agent.ts): the browser owns the edit state, the undo history and the
// WebGL pipeline, so a change made from outside redraws, enters history and
// persists like a hand edit, and the pixels an MCP client sees are the
// export's own. A tab holds an SSE stream open on GET /mcp/bridge and says
// which tools it offers; a call goes down that stream as an event, and the
// answer comes back on POST /mcp/bridge/result. A file a call produces (an
// export's JPEG) comes up separately on PUT /mcp/bridge/blob/<call id>, so
// it never travels as base64 inside JSON.
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";

import type { McpContent, McpToolResult, McpToolSpec } from "./mcp.js";

// A full-resolution decode, a denoise and an export render can each take a
// while on a large RAW; past this, the tab is assumed to be stuck.
const CALL_TIMEOUT_MS = 4 * 60 * 1000;
// The most a blob a call uploads may be: a full-size P3 JPEG at quality 100.
export const BRIDGE_BLOB_LIMIT = 256 * 1024 * 1024;

type Tab = { id: string; response: ServerResponse; tools: McpToolSpec[]; lastActive: number };
type Pending = {
  tab: string;
  resolve: (r: McpToolResult) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  blob?: Buffer;
};

export class BrowserBridge {
  private readonly tabs = new Map<string, Tab>();
  private readonly pending = new Map<string, Pending>();
  // What the last tab offered, kept on disk: an MCP client lists tools when it
  // connects, which may be before any tab is open.
  private known: McpToolSpec[] = [];

  constructor(private readonly toolsPath?: string) {}

  async load(): Promise<void> {
    if (!this.toolsPath) return;
    try {
      const parsed = JSON.parse(await readFile(this.toolsPath, "utf8")) as unknown;
      if (Array.isArray(parsed)) this.known = parsed.filter(isToolSpec);
    } catch {
      // None yet, or unreadable: the first tab to connect writes it.
    }
  }

  /** The tools the editor offers: the active tab's, else what the last one offered. */
  tools(): McpToolSpec[] {
    return this.activeTab()?.tools ?? this.known;
  }

  has(name: string): boolean {
    return this.tools().some(t => t.name === name);
  }

  connected(): boolean {
    return this.tabs.size > 0;
  }

  /** A tab's event stream. It lasts until the tab goes away. */
  open(id: string, response: ServerResponse): void {
    this.tabs.get(id)?.response.end();
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    response.write(": connected\n\n");
    const tab: Tab = { id, response, tools: this.tabs.get(id)?.tools ?? [], lastActive: Date.now() };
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
        p.reject(new Error("The LLR tab running this call was closed or reloaded"));
      }
    });
  }

  /** A tab says what it offers, and that it is the one the user is looking at. */
  async register(id: string, tools: McpToolSpec[] | undefined, active: boolean): Promise<boolean> {
    const tab = this.tabs.get(id);
    if (!tab) return false;
    if (tools) {
      tab.tools = tools.filter(isToolSpec);
      if (JSON.stringify(tab.tools) !== JSON.stringify(this.known)) {
        this.known = tab.tools;
        if (this.toolsPath) await writeFile(this.toolsPath, JSON.stringify(this.known)).catch(() => {});
      }
    }
    if (active) tab.lastActive = Date.now();
    return true;
  }

  /** Tell every tab something changed underneath it (the catalog, from an MCP call). */
  broadcast(event: Record<string, unknown>): void {
    for (const tab of this.tabs.values()) send(tab.response, event);
  }

  /** Run `name` in the tab the user last used. `blob`: the call uploads a file, handed back with the result. */
  call(name: string, args: Record<string, unknown>): Promise<McpToolResult & { blob?: Buffer }> {
    const tab = this.activeTab();
    if (!tab) {
      return Promise.reject(new Error("No LLR tab is open. Open the LLR web app in a browser (pnpm dev, then http://localhost:5173) and call the tool again."));
    }
    const callId = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(callId)) return;
        this.settle(callId);
        reject(new Error(`${name} did not finish within ${CALL_TIMEOUT_MS / 1000} s`));
      }, CALL_TIMEOUT_MS);
      const entry: Pending = {
        tab: tab.id, timer, reject,
        resolve: r => resolve(entry.blob ? { ...r, blob: entry.blob } : r),
      };
      this.pending.set(callId, entry);
      send(tab.response, { type: "call", id: callId, name, args });
    });
  }

  /** The tab's answer to a call. False: no such call is waiting (timed out, or never was). */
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

  private settle(callId: string): void {
    const p = this.pending.get(callId);
    if (p) clearTimeout(p.timer);
    this.pending.delete(callId);
  }

  private activeTab(): Tab | undefined {
    let best: Tab | undefined;
    for (const tab of this.tabs.values()) if (!best || tab.lastActive > best.lastActive) best = tab;
    return best;
  }
}

function send(response: ServerResponse, data: unknown): void {
  if (!response.writableEnded) response.write(`data: ${JSON.stringify(data)}\n\n`);
}

function isToolSpec(v: unknown): v is McpToolSpec {
  const t = v as McpToolSpec | null;
  return !!t && typeof t.name === "string" && /^[\w-]{1,64}$/.test(t.name) && typeof t.description === "string"
    && !!t.inputSchema && typeof t.inputSchema === "object";
}

function isContent(v: unknown): v is McpContent {
  const c = v as McpContent | null;
  return !!c && ((c.type === "text" && typeof c.text === "string")
    || (c.type === "image" && typeof c.data === "string" && typeof c.mimeType === "string"));
}
