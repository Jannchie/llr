// The dev launcher: the API and the Vite dev server as two direct children,
// and one way to stop both.
//
// It replaces `pnpm --parallel`, which on Windows left processes behind:
// pnpm runs each script through a shell and tsx through a second node, and
// when the chain is cut short — a closed terminal, a killed task — nothing
// tells the far end, so the API, its worker and Vite kept their ports. Here:
//
// * each child is plain `node` (tsx as an --import, not a wrapper process)
//   with an IPC channel;
// * Ctrl+C (or SIGTERM, a closed console, Ctrl+Break) asks each child over
//   that channel to shut down — on Windows a signal sent to a child is a hard
//   kill, which would skip the API stopping its worker and checkpointing the
//   catalog — and kills the trees only if they are still up after a grace;
// * if this process is itself killed outright, the IPC channels close, and
//   each child takes that as the order to stop (apps/api/src/index.ts,
//   apps/web/vite.config.ts). The API in turn closes the worker's stdin, and
//   the worker exits on EOF.
//
// If either child exits on its own, the other is stopped too: half a dev
// stack is not one anybody wants left running.
//
//   node scripts/dev.mjs [--lan] [vite args]
import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const lan = process.argv.includes("--lan");
// Anything else goes to Vite (e.g. `--port 41199 --strictPort` for a second
// instance; the API's port is the PORT env var).
const viteArgs = process.argv.slice(2).filter((arg) => arg !== "--lan");
const GRACE_MS = 10_000;
// Where Vite serves the web app (its --port, else vite.config's), for the
// API's headless renderer to load (apps/api/src/renderer-host.ts).
const portArg = viteArgs.indexOf("--port");
const webPort = portArg >= 0 ? viteArgs[portArg + 1] : "41180";

const specs = [
  {
    name: "api",
    color: 36,
    cwd: resolve(root, "apps/api"),
    args: ["--import", "tsx", "--disable-warning=ExperimentalWarning", "src/index.ts", ...(lan ? ["--lan"] : [])],
  },
  {
    name: "web",
    color: 35,
    cwd: resolve(root, "apps/web"),
    args: [resolve(root, "apps/web/node_modules/vite/bin/vite.js"), "--host", lan ? "0.0.0.0" : "127.0.0.1", ...viteArgs],
  },
];

const children = specs.map((spec) => {
  const child = spawn(process.execPath, spec.args, {
    cwd: spec.cwd,
    env: { ...process.env, FORCE_COLOR: process.env.FORCE_COLOR ?? "1", LLR_WEB_URL: process.env.LLR_WEB_URL ?? `http://127.0.0.1:${webPort}` },
    // stdin stays an open pipe that is never written: Vite stops when its
    // stdin ends, which here means exactly "the launcher is gone".
    stdio: ["pipe", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  const tag = `\x1b[${spec.color}m${spec.name} |\x1b[0m `;
  for (const [stream, out] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
    createInterface({ input: stream }).on("line", (line) => out.write(tag + line + "\n"));
  }
  child.on("exit", (code, signal) => {
    if (!stopping) {
      console.log(`${tag}exited (${signal ?? code}); stopping the rest`);
      void stopAll(code ?? 1);
    }
  });
  return child;
});

function killTree(pid) {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore" });
  } else {
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
}

const exited = (child) => child.exitCode !== null || child.signalCode !== null
  ? Promise.resolve()
  : new Promise((done) => child.once("exit", done));

let stopping = false;
async function stopAll(code) {
  if (stopping) return;
  stopping = true;
  for (const child of children) {
    if (child.connected) child.send({ type: "llr:shutdown" }, () => {});
  }
  const timeout = new Promise((done) => setTimeout(() => done("timeout"), GRACE_MS).unref());
  const settled = await Promise.race([Promise.all(children.map(exited)), timeout]);
  if (settled === "timeout") {
    console.log("dev: still running after the grace period, killing");
    for (const child of children) killTree(child.pid);
  }
  process.exit(code);
}

// SIGBREAK is Ctrl+Break and SIGHUP a closed console window on Windows.
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"]) {
  process.on(signal, () => void stopAll(0));
}
