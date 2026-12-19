/**
 * This tab's end of the MCP bridge (apps/api/src/mcp-bridge.ts): the tools an
 * MCP client calls that need the editor — rendering, reading and changing an
 * edit, exporting — run here, against the same reactive state the sliders
 * drive, as the assistant's do. The tab holds an event stream open on the API,
 * says which tools it offers whenever it (re)connects, and claims the calls
 * for itself whenever it gains focus: of several open tabs, the one used last
 * runs them. Calls run one at a time, in the order they came, since they all
 * act on the one photo the editor has open.
 */
import { onBeforeUnmount, onMounted } from "vue";
import { API } from "../api";
import type { ToolContent } from "./useAssistant";

export type McpBrowserTool = {
  description: string;
  inputSchema: Record<string, unknown>;
  /** Looks without changing anything (MCP's readOnlyHint). */
  readOnly?: boolean;
  /** `blob`: a file the call produced (an export), sent up ahead of the result. */
  run: (args: Record<string, unknown>) => Promise<ToolContent[] | { content: ToolContent[]; blob: Blob }>;
};

export function useMcpBridge(opts: {
  tools: () => Record<string, McpBrowserTool>;
  /** The server changed the library under this tab (an MCP call): re-read what is shown. `removed`: photos it deleted. */
  onCatalogChanged: (removed: string[]) => void;
}) {
  const tab = crypto.randomUUID();
  const base = `${API}/mcp/bridge`;
  let source: EventSource | null = null;
  let queue: Promise<void> = Promise.resolve();

  const specs = () => Object.entries(opts.tools()).map(([name, t]) => ({
    name, description: t.description, inputSchema: t.inputSchema,
    annotations: t.readOnly ? { readOnlyHint: true } : { readOnlyHint: false },
  }));

  async function post(path: string, body: unknown): Promise<void> {
    await fetch(`${base}/${path}?tab=${tab}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  }

  function register(withTools: boolean): void {
    void post("register", { ...(withTools ? { tools: specs() } : {}), active: document.hasFocus() || document.visibilityState === "visible" }).catch(() => {});
  }

  async function runCall(id: string, name: string, args: Record<string, unknown>): Promise<void> {
    let body: Record<string, unknown>;
    try {
      const tool = opts.tools()[name];
      if (!tool) throw new Error(`This LLR tab has no tool ${name}; reload it`);
      const out = await tool.run(args ?? {});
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
    source = new EventSource(`${base}?tab=${tab}`);
    // Also on every reconnect: an API restart forgets the tabs it had.
    source.onopen = () => register(true);
    source.onmessage = (e: MessageEvent<string>) => {
      let ev: { type?: string; id?: string; name?: string; args?: Record<string, unknown>; removed?: unknown };
      try { ev = JSON.parse(e.data); } catch { return; }
      if (ev.type === "call" && typeof ev.id === "string" && typeof ev.name === "string") {
        const { id, name, args = {} } = ev;
        queue = queue.then(() => runCall(id, name, args));
      } else if (ev.type === "catalog") {
        opts.onCatalogChanged(Array.isArray(ev.removed) ? ev.removed.filter((x): x is string => typeof x === "string") : []);
      }
    };
  }

  const claim = () => { if (source?.readyState === EventSource.OPEN) register(false); };
  const onVisible = () => { if (document.visibilityState === "visible") claim(); };
  onMounted(() => {
    connect();
    window.addEventListener("focus", claim);
    document.addEventListener("visibilitychange", onVisible);
  });
  onBeforeUnmount(() => {
    source?.close();
    window.removeEventListener("focus", claim);
    document.removeEventListener("visibilitychange", onVisible);
  });
}
