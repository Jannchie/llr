// The Model Context Protocol endpoint, as JSON-RPC over Streamable HTTP in
// its stateless form: each POST carries one message (or a batch) and is
// answered with plain JSON, never an SSE stream, and no session id is handed
// out — every tool call stands on its own, so there is nothing to resume.
// Only the tools capability is offered. Pure: what the tools are and how a
// call runs is the caller's (mcp-tools.ts).

export type McpContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export type McpToolResult = { content: McpContent[]; isError?: boolean };

export type McpToolSpec = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; title?: string };
};

export type McpHost = {
  name: string;
  version: string;
  instructions?: string;
  tools: () => McpToolSpec[] | Promise<McpToolSpec[]>;
  /** Run a tool. A throw becomes an `isError` result, which the model reads; an unknown name is a protocol error. */
  call: (name: string, args: Record<string, unknown>) => Promise<McpToolResult>;
};

// Newest first; a client asking for one of these gets it back, anything else the newest.
export const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

type JsonRpcId = string | number | null;
type JsonRpcResponse = { jsonrpc: "2.0"; id: JsonRpcId; result?: unknown; error?: { code: number; message: string } };

export class McpUnknownTool extends Error {}

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

const errorOf = (id: JsonRpcId, code: number, message: string): JsonRpcResponse => ({ jsonrpc: "2.0", id, error: { code, message } });

async function handleOne(host: McpHost, message: unknown): Promise<JsonRpcResponse | null> {
  if (!message || typeof message !== "object" || (message as { jsonrpc?: unknown }).jsonrpc !== "2.0") {
    return errorOf(null, INVALID_REQUEST, "Not a JSON-RPC 2.0 message");
  }
  const m = message as { id?: JsonRpcId; method?: unknown; params?: unknown };
  // A response or a notification from the client: nothing to answer.
  if (typeof m.method !== "string") return null;
  const isNotification = m.id === undefined;
  if (isNotification) return null;
  const id = m.id ?? null;
  const params = (m.params && typeof m.params === "object" ? m.params : {}) as Record<string, unknown>;
  switch (m.method) {
    case "initialize": {
      const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      return {
        jsonrpc: "2.0", id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: host.name, version: host.version },
          ...(host.instructions ? { instructions: host.instructions } : {}),
        },
      };
    }
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: await host.tools() } };
    case "tools/call": {
      if (typeof params.name !== "string") return errorOf(id, INVALID_PARAMS, "Expected a tool name");
      const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
        ? params.arguments as Record<string, unknown> : {};
      try {
        return { jsonrpc: "2.0", id, result: await host.call(params.name, args) };
      } catch (error) {
        if (error instanceof McpUnknownTool) return errorOf(id, INVALID_PARAMS, `Unknown tool: ${params.name}`);
        const text = error instanceof Error ? error.message : String(error);
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: true } };
      }
    }
    default:
      return errorOf(id, METHOD_NOT_FOUND, `Method not found: ${m.method}`);
  }
}

/**
 * Answer one POST body (already read as text). Null: it held only
 * notifications or responses, which the transport answers with 202 and no body.
 */
export async function handleMcpBody(host: McpHost, body: string): Promise<unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return errorOf(null, PARSE_ERROR, "Parse error");
  }
  if (Array.isArray(parsed)) {
    if (!parsed.length) return errorOf(null, INVALID_REQUEST, "Empty batch");
    // In order, one at a time: a batch answers in the order it was asked, and a later call may build on an earlier one (set_edit, then compare).
    const out: JsonRpcResponse[] = [];
    for (const m of parsed) {
      const r = await handleOne(host, m);
      if (r) out.push(r);
    }
    return out.length ? out : null;
  }
  return handleOne(host, parsed);
}

export const textResult = (value: unknown): McpToolResult => ({
  content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }],
});
