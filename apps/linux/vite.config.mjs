import path from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = __dirname;
const pathsProject = path.resolve(projectRoot, "../desktop/tsconfig.paths.json");

export default defineConfig(() => ({
  root: projectRoot,
  base: "./",
  plugins: [react(), tsconfigPaths({ projects: [pathsProject] })],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    chunkSizeWarningLimit: 3000,
    rollupOptions: {
      input: path.resolve(projectRoot, "index.html"),
    },
  },
}));
