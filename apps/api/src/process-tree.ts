import { spawnSync } from "node:child_process";

/**
 * Kill a process and everything it started. On Windows `process.kill` is
 * TerminateProcess on that one pid, which orphans its children — the worker
 * runs as uv -> llr-worker.exe -> python -> python — so the tree goes by
 * taskkill /T instead.
 */
export function killTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore" });
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}
