import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import { resolve } from "node:path";

export default defineConfig({
  plugins: [solid()],
  server: { strictPort: true, port: 5173 },
  build: {
    target: "es2022",
    emptyOutDir: true,
    rolldownOptions: {
      input: {
        main: resolve(import.meta.dirname, "index.html"),
        mobile: resolve(import.meta.dirname, "mobile.html"),
      },
    },
  },
});
