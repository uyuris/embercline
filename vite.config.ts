import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

const CLIENT_ASSET_COPIES = [
  { src: "client/install.sh", dest: "install.sh" },
  { src: "client/filter.mjs", dest: "client/filter.mjs" },
  { src: "client/embercline-hook.mjs", dest: "client/embercline-hook.mjs" },
] as const;

function copyClientAssetsPlugin(): Plugin {
  const repoRoot = import.meta.dirname;
  const outDir = resolve(repoRoot, "dist/client");

  return {
    name: "embercline-copy-client-assets",
    apply: "build",
    closeBundle() {
      for (const entry of CLIENT_ASSET_COPIES) {
        const srcPath = resolve(repoRoot, entry.src);
        const destPath = resolve(outDir, entry.dest);
        mkdirSync(dirname(destPath), { recursive: true });
        copyFileSync(srcPath, destPath);
      }
    },
  };
}

export default defineConfig({
  root: resolve(import.meta.dirname, "web"),
  plugins: [copyClientAssetsPlugin()],
  build: {
    outDir: resolve(import.meta.dirname, "dist/client"),
    emptyOutDir: true,
  },
});
