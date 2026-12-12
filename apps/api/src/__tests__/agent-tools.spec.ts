import type { ServerResponse } from "node:http";

import { fauxAssistantMessage, fauxToolCall, type FauxProviderHandle } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";

import { handleAgentPrompt, handleAgentToolResult } from "../agent.js";

// The agent's own loop, against pi-ai's scripted provider in place of a real one.
const faux = vi.hoisted(() => ({ handle: null as unknown as FauxProviderHandle }));
vi.mock("@earendil-works/pi-ai/providers/all", async (original) => {
  const actual = await original<typeof import("@earendil-works/pi-ai/providers/all")>();
  const { fauxProvider } = await import("@earendil-works/pi-ai");
  faux.handle = fauxProvider();
  return {
    ...actual,
    builtinModels: (...args: Parameters<typeof actual.builtinModels>) => {
      const models = actual.builtinModels(...args);
      models.setProvider(faux.handle.provider);
      return models;
    },
  };
});

// What the browser would read off the event stream.
function eventStream(): { events: { type: string; toolCallId?: string }[]; response: ServerResponse } {
  const events: { type: string; toolCallId?: string }[] = [];
  let ended = false;
  const response = {
    get writableEnded() { return ended; },
    writeHead: () => response,
    write: (chunk: string) => {
      for (const line of chunk.split("\n")) if (line.startsWith("data: ")) events.push(JSON.parse(line.slice(6)));
      return true;
    },
    end: () => { ended = true; },
    on: () => response,
    off: () => response,
  };
  return { events, response: response as unknown as ServerResponse };
}

const tool = (name: string, role: "mutate" | "inspect") =>
  ({ name, role, description: name, parameters: { type: "object", properties: {} } });
const answer = (toolCallId: string) =>
  handleAgentToolResult({ session: "one-at-a-time", toolCallId, content: [{ type: "text", text: "{}" }] });

describe("the assistant's tool calls", () => {
  // Every tool acts on the one photo the browser holds. A look that starts
  // while the edit written before it is still landing (a re-decode, a stored
  // edit being rewritten) renders the photo as it was.
  it("run one at a time when a message carries several: the next starts once the last has answered", async () => {
    faux.handle.setResponses([
      fauxAssistantMessage([fauxToolCall("set_edit", {}, { id: "edit" }), fauxToolCall("compare", {}, { id: "look" })], { stopReason: "toolUse" }),
      fauxAssistantMessage("done"),
    ]);
    const { events, response } = eventStream();
    const started = () => events.filter(e => e.type === "tool_execution_start").map(e => e.toolCallId);
    const run = handleAgentPrompt({
      session: "one-at-a-time", text: "brighter", systemPrompt: "", model: { provider: "faux", id: "faux-1" },
      tools: [tool("set_edit", "mutate"), tool("compare", "inspect")],
    }, response);

    await vi.waitFor(() => expect(started()).toContain("edit"));
    // Long enough for a loop that does not wait to have started the second.
    await new Promise(done => setTimeout(done, 50));
    expect(started()).toEqual(["edit"]);

    expect(answer("edit")).toBe(true);
    await vi.waitFor(() => expect(started()).toEqual(["edit", "look"]));
    expect(answer("look")).toBe(true);
    await run;
    expect(events.at(-1)).toEqual({ type: "agent_end" });
  });
});
