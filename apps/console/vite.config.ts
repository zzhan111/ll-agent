import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Host names the console may be opened under (vite rejects other Host headers). localhost and IPs always work;
// set CONSOLE_ALLOWED_HOSTS="console.intranet,ll.corp.example" when serving it under a DNS name.
const allowedHosts = (process.env.CONSOLE_ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean);

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: { port: 5173, host: "127.0.0.1", allowedHosts },
  preview: { allowedHosts },
});
