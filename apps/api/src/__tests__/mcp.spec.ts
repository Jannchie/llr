import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";

import { handleMcpBody, McpUnknownTool, textResult, type McpHost } from "../mcp.js";
import { BrowserBridge } from "../mcp-bridge.js";

const host: McpHost = {
  name: "llr", version: "0.0.0", instructions: "hi",
  tools: () => [{ name: "echo", description: "echo", inputSchema: { type: "object" } }],
  call: async (name, args) => {
    if (name === "boom") throw new Error("it broke");
    if (name !== "echo") throw new McpUnknownTool(name);
    return textResult(args);
  },
};

const rpc = (method: string, params?: unknown, id: number | null = 1) => JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, ...(params ? { params } : {}) });

describe("MCP JSON-RPC", () => {
  it("negotiates the version the client asks for when it knows it, else its newest", async () => {
    expect(await handleMcpBody(host, rpc("initialize", { protocolVersion: "2025-03-26" }))).toMatchObject({
      id: 1, result: { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "llr" }, instructions: "hi" },
    });
    expect(await handleMcpBody(host, rpc("initialize", { protocolVersion: "1999-01-01" }))).toMatchObject({ result: { protocolVersion: "2025-11-25" } });
  });

  it("lists and calls tools; a throw is a tool error the model reads, an unknown name a protocol error", async () => {
    expect(await handleMcpBody(host, rpc("tools/list"))).toMatchObject({ result: { tools: [{ name: "echo" }] } });
    expect(await handleMcpBody(host, rpc("tools/call", { name: "echo", arguments: { a: 1 } }))).toEqual({
      jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "{\"a\":1}" }] },
    });
    expect(await handleMcpBody(host, rpc("tools/call", { name: "boom" }))).toMatchObject({ result: { isError: true, content: [{ text: "it broke" }] } });
    expect(await handleMcpBody(host, rpc("tools/call", { name: "nope" }))).toMatchObject({ error: { code: -32602 } });
  });

  it("answers nothing to notifications, and batches in order", async () => {
    expect(await handleMcpBody(host, rpc("notifications/initialized", undefined, null))).toBeNull();
    const out = await handleMcpBody(host, `[${rpc("ping", undefined, 1)},${rpc("notifications/initialized", undefined, null)},${rpc("nope", undefined, 2)}]`);
    expect(out).toMatchObject([{ id: 1, result: {} }, { id: 2, error: { code: -32601 } }]);
  });

  it("reports unparseable and malformed messages", async () => {
    expect(await handleMcpBody(host, "{")).toMatchObject({ id: null, error: { code: -32700 } });
    expect(await handleMcpBody(host, "{\"id\":1}")).toMatchObject({ error: { code: -32600 } });
  });
});

// A ServerResponse stand-in that records the SSE frames written to it.
function fakeResponse() {
  const r = new EventEmitter() as EventEmitter & { frames: unknown[]; writableEnded: boolean; end: () => void };
  r.frames = [];
  r.writableEnded = false;
  Object.assign(r, {
    writeHead: () => r,
    write: (chunk: string) => {
      if (chunk.startsWith("data: ")) r.frames.push(JSON.parse(chunk.slice(6)));
      return true;
    },
    end: () => { r.writableEnded = true; r.emit("close"); },
  });
  return r;
}

describe("browser bridge", () => {
  const spec = { name: "view_image", description: "look", inputSchema: { type: "object" } };

  it("sends a call to the tab used last and settles it with the tab's answer, blob included", async () => {
    const bridge = new BrowserBridge();
    const a = fakeResponse();
    const b = fakeResponse();
    bridge.open("a", a as unknown as ServerResponse);
    bridge.open("b", b as unknown as ServerResponse);
    await bridge.register("a", [spec], true);
    expect(bridge.tools()).toEqual([spec]);
    const pending = bridge.call("view_image", { x: 1 });
    expect(a.frames).toMatchObject([{ type: "call", name: "view_image", args: { x: 1 } }]);
    expect(b.frames).toEqual([]);
    const id = (a.frames[0] as { id: string }).id;
    expect(bridge.result("b", id, [], undefined)).toBe(false); // not b's call
    expect(bridge.blob("a", id, Buffer.from("jpg"))).toBe(true);
    expect(bridge.result("a", id, [{ type: "text", text: "ok" }], undefined)).toBe(true);
    const out = await pending;
    expect(out.content).toEqual([{ type: "text", text: "ok" }]);
    expect(out.blob?.toString()).toBe("jpg");
  });

  it("fails calls in flight when their tab goes away, and refuses calls with no tab", async () => {
    const bridge = new BrowserBridge();
    await expect(bridge.call("view_image", {})).rejects.toThrow(/No LLR tab/);
    const a = fakeResponse();
    bridge.open("a", a as unknown as ServerResponse);
    const pending = bridge.call("view_image", {});
    a.end();
    await expect(pending).rejects.toThrow(/closed or reloaded/);
    expect(bridge.connected()).toBe(false);
  });

  it("passes on an error the tab reports", async () => {
    const bridge = new BrowserBridge();
    const a = fakeResponse();
    bridge.open("a", a as unknown as ServerResponse);
    const pending = bridge.call("set_edit", {});
    bridge.result("a", (a.frames[0] as { id: string }).id, undefined, "No image is loaded");
    await expect(pending).rejects.toThrow("No image is loaded");
  });
});
