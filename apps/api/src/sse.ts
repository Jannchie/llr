import type { ServerResponse } from "node:http";

/**
 * Turn `response` into a server-sent event stream: `send` writes one event of
 * JSON, and a comment line goes out every 15 s until the stream closes —
 * otherwise an idle proxy, or the server's own socket timeout, cuts a stream
 * that has nothing to say for a while.
 */
export function openSse(response: ServerResponse): { send: (data: unknown) => void } {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
  const heartbeat = setInterval(() => { if (!response.writableEnded) response.write(": ping\n\n"); }, 15_000);
  response.on("close", () => clearInterval(heartbeat));
  return { send: data => { if (!response.writableEnded) response.write(`data: ${JSON.stringify(data)}\n\n`); } };
}
