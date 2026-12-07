import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const API = "http://localhost:8000";

// Built into server/dist/public, which the API serves from the same origin.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  // "@/x" -> src/x (shadcn/ui convention; mirrored in tsconfig paths).
  resolve: { alias: [{ find: /^@\//, replacement: "/src/" }] },
  build: { outDir: "../dist/public", emptyOutDir: true, sourcemap: false },
  server: {
    port: 5173,
    // Dev only: requests reach the API with its own Origin, so its same-origin check (CSRF) passes for saves made from
    // this dev server. Production serves the dashboard from the API's origin and needs nothing like this.
    proxy: Object.fromEntries(
      ["/api", "/auth"].map((p) => [p, { target: API, headers: { origin: API } }]),
    ),
  },
});
