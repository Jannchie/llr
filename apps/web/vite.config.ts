import vue from "@vitejs/plugin-vue";
import { defineConfig, type Plugin } from "vite";

// Overridable so a second dev instance (another PORT for the api, --port for
// vite) can run beside one that is already up.
const apiTarget = process.env.LLR_API_URL ?? "http://localhost:41190";

// Under the dev launcher (scripts/dev.mjs) the dev server is a child with an
// IPC channel: it is asked to stop over that channel, since on Windows a
// signal sent to a child is a hard kill, and it stops on its own when the
// channel closes — which is what happens when the launcher itself is killed
// outright and would otherwise leave this process holding the port.
function exitWithLauncher(): Plugin {
  return {
    name: "llr:exit-with-launcher",
    apply: "serve",
    configureServer(server) {
      if (!process.send) return;
      let stopping = false;
      const stop = (): void => {
        if (stopping) return;
        stopping = true;
        setTimeout(() => process.exit(1), 5000).unref();
        void server.close().finally(() => process.exit(0));
      };
      process.on("message", (message) => {
        if ((message as { type?: unknown } | null)?.type === "llr:shutdown") stop();
      });
      process.on("disconnect", stop);
    },
  };
}

export default defineConfig(({ command }) => ({
  plugins: [vue(), exitWithLauncher()],
  // Where a page opened on this machine can reach the API without the proxy
  // (api.ts bulkBase): a 33 MP decode is ~200 MB, and the proxy's re-chunking
  // costs half a second of it. 127.0.0.1 because that is what the API binds,
  // and "localhost" may resolve to ::1 first.
  define: command === "serve"
    ? { "import.meta.env.VITE_API_DIRECT": JSON.stringify(apiTarget.replace("//localhost", "//127.0.0.1")) }
    : {},
  server: {
    // The host is the script's: `dev` binds this machine only, `dev:lan`
    // 0.0.0.0 (and starts the API in its LAN mode, which is what lets a page
    // opened by a network IP through the origin gate).
    port: 41180,
    proxy: {
      "/api": {
        target: apiTarget,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ""),
      },
    },
  },
  build: {
    target: "esnext",
  },
}));
