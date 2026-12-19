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
  it("runs calls in the renderer and settles them with its answer, blob included", async () => {
    const bridge = new BrowserBridge();
    const user = fakeResponse();
    const renderer = fakeResponse();
    bridge.open("u", "user", user as unknown as ServerResponse);
    await expect(bridge.call("render_view", {})).rejects.toThrow(/not running/);
    bridge.open("r", "renderer", renderer as unknown as ServerResponse);
    expect(bridge.hasRenderer()).toBe(true);
    const pending = bridge.call("render_view", { x: 1 });
    expect(renderer.frames).toMatchObject([{ type: "call", name: "render_view", args: { x: 1 } }]);
    expect(user.frames).toEqual([]);
    const id = (renderer.frames[0] as { id: string }).id;
    expect(bridge.result("u", id, [], undefined)).toBe(false); // not the user tab's call
    expect(bridge.blob("r", id, Buffer.from("jpg"))).toBe(true);
    expect(bridge.result("r", id, [{ type: "text", text: "ok" }], undefined)).toBe(true);
    const out = await pending;
    expect(out.content).toEqual([{ type: "text", text: "ok" }]);
    expect(out.blob?.toString()).toBe("jpg");
  });

  it("knows the photo open in the user's tab used last, and asks only the tabs holding a photo", async () => {
    const bridge = new BrowserBridge();
    const a = fakeResponse();
    const b = fakeResponse();
    bridge.open("a", "user", a as unknown as ServerResponse);
    bridge.open("b", "user", b as unknown as ServerResponse);
    bridge.update("a", { openPhoto: "p1", active: true });
    bridge.update("b", { openPhoto: "p2" });
    expect(bridge.openPhoto()).toBe("p1");
    const asked = bridge.callHolders("p2", "flush_edit", { photo: "p2" }, 1000);
    expect(a.frames).toEqual([]);
    expect(b.frames).toMatchObject([{ type: "call", name: "flush_edit" }]);
    bridge.result("b", (b.frames[0] as { id: string }).id, [], undefined);
    await asked;
    bridge.broadcast({ type: "edit", id: "p2" });
    expect(a.frames).toMatchObject([{ type: "edit", id: "p2" }]);
  });

  it("fails calls in flight when their page goes away, and passes on an error it reports", async () => {
    const bridge = new BrowserBridge();
    const r = fakeResponse();
    bridge.open("r", "renderer", r as unknown as ServerResponse);
    const failing = bridge.call("render_view", {});
    bridge.result("r", (r.frames[0] as { id: string }).id, undefined, "WebGL2 unavailable");
    await expect(failing).rejects.toThrow("WebGL2 unavailable");
    const pending = bridge.call("render_view", {});
    r.end();
    await expect(pending).rejects.toThrow(/went away/);
    expect(bridge.hasRenderer()).toBe(false);
  });
});
