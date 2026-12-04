import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick, ref } from "vue";
import { useAssistant } from "../composables/useAssistant";

// A run outlives a switch to another photo: its tool calls go on acting on the
// photo the run is about, and wait only while that photo cannot be worked on.

const flush = async () => { for (let i = 0; i < 5; i++) { await nextTick(); await new Promise(r => setTimeout(r, 0)); } };

function sse(events: unknown[]): { body: ReadableStream<Uint8Array>; finish: () => void } {
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { ctl = c; } });
  const enc = new TextEncoder();
  for (const e of events) ctl.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`));
  return { body, finish: () => ctl.close() };
}

describe("assistant run across a photo switch", () => {
  let posts: { action: string; body: Record<string, unknown> }[];
  let stream: ReturnType<typeof sse>;

  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    });
    posts = [];
    stream = sse([{ type: "tool_execution_start", toolCallId: "c1", toolName: "look", args: {} }]);
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const action = url.split("/agent/")[1];
      if (action === "models") return new Response(JSON.stringify({ providers: [] }));
      posts.push({ action, body: JSON.parse(String(init?.body ?? "{}")) });
      if (action === "prompt") return new Response(stream.body);
      return new Response("{}");
    }));
  });
  afterEach(() => vi.unstubAllGlobals());

  function setup() {
    const scope = ref<string | null>("a");
    const ready = ref(true);
    const ran: (string | null)[] = [];
    const chat = useAssistant({
      tools: () => ({ look: { description: "", parameters: {}, run: (_args, about) => { ran.push(about); return [{ type: "text", text: "ok" }]; } } }),
      systemPrompt: () => "",
      scope: () => scope.value,
      ready: () => ready.value,
    });
    return { scope, ready, ran, chat };
  }

  it("keeps running on the photo it is about after another is opened", async () => {
    const { scope, ran, chat } = setup();
    const sent = chat.send("brighten");
    scope.value = "b";
    await flush();
    expect(ran).toEqual(["a"]);
    expect(chat.running.value.has("a")).toBe(true);
    expect(posts.some(p => p.action === "abort")).toBe(false);
    expect(posts.find(p => p.action === "tool-result")?.body.toolCallId).toBe("c1");
    stream.finish();
    await sent;
    expect(chat.running.value.size).toBe(0);
  });

  it("holds a tool call until its photo is ready", async () => {
    const { ready, ran, chat } = setup();
    ready.value = false;
    const sent = chat.send("brighten");
    await flush();
    expect(ran).toEqual([]);
    ready.value = true;
    await flush();
    expect(ran).toEqual(["a"]);
    stream.finish();
    await sent;
  });

  it("fails a waiting tool call when the run is stopped", async () => {
    const { ready, ran, chat } = setup();
    ready.value = false;
    const sent = chat.send("brighten");
    await flush();
    chat.abort();
    await flush();
    expect(ran).toEqual([]);
    expect(posts.find(p => p.action === "tool-result")?.body.error).toBe("aborted");
    stream.finish();
    await sent;
  });
});
