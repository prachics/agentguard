/// <reference types="vitest/config" />
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// In development the console runs on Vite's server and the admin API on its own
// port (3334 unless AGENTGUARD_ADMIN_URL says otherwise). The proxy makes the
// requests look like the console's own: the API refuses any other Origin.
const admin = process.env.AGENTGUARD_ADMIN_URL ?? "http://127.0.0.1:3334";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    proxy: {
      "/admin": {
        target: admin,
        changeOrigin: true,
        configure: (proxy) => proxy.on("proxyReq", (req) => req.removeHeader("origin")),
      },
    },
  },
  build: { outDir: "dist", emptyOutDir: true },
  test: { environment: "jsdom", setupFiles: ["src/test-setup.ts"] },
});
