/**
 * This page's end of the server's bridge (apps/api/src/mcp-bridge.ts). The
 * MCP tools run on the server; a page takes part in one of two ways:
 *
 * - `user`, every tab the user opens: it says which photo it has open (the
 *   tools' default photo), saves on request before the server changes an edit
 *   it holds, and hears when an edit, the library or the recipes changed
 *   under it, so it can follow along.
 * - `renderer`, the headless page the server starts (`?renderer=1`): it runs
 *   the WebGL pipeline for the tools that need pixels.
 *
 * Calls run one at a time, in the order they came.
 */
import { onBeforeUnmount, onMounted, watch, type Ref } from "vue";
import { API } from "../api";
import type { ToolContent } from "./useAssistant";

/** What a call answers: content, and for an export the file, sent up ahead of it. */
export type BridgeAnswer = ToolContent[] | { content: ToolContent[]; blob: Blob };
export type BridgeHandler = (args: Record<string, unknown>) => Promise<BridgeAnswer>;
export type BridgeEvent = { type: string; id?: string; removed?: string[] };

export function useMcpBridge(opts: {
  role: "user" | "renderer";
  /** What this page runs when the server asks, by name. */
  handlers: Record<string, BridgeHandler>;
  /** Something changed on the server under this page. */
  onEvent?: (event: BridgeEvent) => void;
  /** The photo this tab has open, reported for the tools' default (user tabs). */
  openPhoto?: Ref<string | null>;
}) {
  const tab = crypto.randomUUID();
  const base = `${API}/mcp/bridge`;
  let source: EventSource | null = null;
  let queue: Promise<void> = Promise.resolve();

  async function post(path: string, body: unknown): Promise<void> {
    await fetch(`${base}/${path}?tab=${tab}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  }

  function report(active: boolean): void {
    if (opts.role !== "user" || source?.readyState !== EventSource.OPEN) return;
    void post("state", { openPhoto: opts.openPhoto?.value ?? null, active }).catch(() => {});
  }

  async function runCall(id: string, name: string, args: Record<string, unknown>): Promise<void> {
    let body: Record<string, unknown>;
    try {
      const handler = opts.handlers[name];
      if (!handler) throw new Error(`This page cannot run ${name}; reload it`);
      const out = await handler(args ?? {});
      if (Array.isArray(out)) body = { id, content: out };
      else {
        const r = await fetch(`${base}/blob/${id}?tab=${tab}`, { method: "PUT", headers: { "content-type": "application/octet-stream" }, body: out.blob });
        if (!r.ok) throw new Error(`Could not hand the file to the server: ${r.status}`);
        body = { id, content: out.content };
      }
    } catch (err) {
      body = { id, error: err instanceof Error ? err.message : String(err) };
    }
    await post("result", body).catch(() => {});
  }

  function connect(): void {
    source = new EventSource(`${base}?tab=${tab}&role=${opts.role}`);
    // Also on every reconnect: an API restart forgets the pages it had.
    source.onopen = () => report(document.visibilityState === "visible");
    source.onmessage = (e: MessageEvent<string>) => {
      let ev: BridgeEvent & { name?: string; args?: Record<string, unknown> };
      try { ev = JSON.parse(e.data); } catch { return; }
      if (ev.type === "call" && typeof ev.id === "string" && typeof ev.name === "string") {
        const { id, name, args = {} } = ev;
        queue = queue.then(() => runCall(id, name, args));
      } else {
        opts.onEvent?.(ev);
      }
    };
  }

  const onFocus = () => report(true);
  const onVisible = () => { if (document.visibilityState === "visible") report(true); };
  if (opts.openPhoto) watch(opts.openPhoto, () => report(document.visibilityState === "visible"));
  onMounted(() => {
    connect();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
  });
  onBeforeUnmount(() => {
    source?.close();
    window.removeEventListener("focus", onFocus);
    document.removeEventListener("visibilitychange", onVisible);
  });
}
