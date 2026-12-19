// MCP over stdio, for clients that only start a local process (Claude
// Desktop's config, some IDEs): every line on stdin is a JSON-RPC message,
// relayed to the running API's POST /mcp, and every answer goes out on stdout
// as one line. The API must already be running (pnpm dev); this holds no
// state of its own. LLR_API_URL points it elsewhere.
import { createInterface } from "node:readline";

const endpoint = `${(process.env.LLR_API_URL ?? "http://127.0.0.1:41190").replace(/\/$/, "")}/mcp`;

const write = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);

// One at a time, in order: each answer goes out in the order its request came in.
let queue: Promise<void> = Promise.resolve();
createInterface({ input: process.stdin }).on("line", line => {
  if (!line.trim()) return;
  queue = queue.then(() => relay(line));
});

async function relay(line: string): Promise<void> {
  let id: unknown = null;
  try {
    id = (JSON.parse(line) as { id?: unknown }).id ?? null;
  } catch {
    // The API answers a parse error itself.
  }
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: line,
    });
    if (res.status === 202) return;
    const text = await res.text();
    if (!res.ok && !text.startsWith("{") && !text.startsWith("[")) throw new Error(`${res.status} ${text}`);
    process.stdout.write(`${text.replace(/\n\s*/g, "")}\n`);
  } catch (error) {
    if (id === null) return;
    write({ jsonrpc: "2.0", id, error: { code: -32000, message: `LLR API unreachable at ${endpoint} (is pnpm dev running?): ${error instanceof Error ? error.message : String(error)}` } });
  }
}
