import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // `npm run dev:api` serves the API with a simulated cluster.
    proxy: { "/api": { target: "http://localhost:8080", changeOrigin: true } },
  },
});
