import { resolve } from "node:path";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

// HOLOCRON_OUT=out-foo builds into another folder, so parallel builds don't collide.
const out = resolve(__dirname, process.env.HOLOCRON_OUT || "out");

const alias = {
  "@core": resolve(__dirname, "src/core"),
  "@shared": resolve(__dirname, "src/shared"),
};

// Strip legacy .woff/.ttf fallback font rules from KaTeX CSS: Electron runs Chromium 140,
// which always loads .woff2, saving ~780 KB and 40 unused font files in the packaged app.
const stripLegacyKatexFonts = {
  name: "strip-legacy-katex-fonts",
  enforce: "pre" as const,
  transform(code: string, id: string) {
    const clean = id.split("?")[0]!;
    if (!clean.endsWith("katex.min.css") && !clean.endsWith("katex.css")) return null;
    return code.replace(/,url\(fonts\/[^)]+\.(?:woff|ttf)\)\s*format\("[^"]+"\)/g, "");
  },
};

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias },
    build: {
      outDir: resolve(out, "main"),
      rollupOptions: {
        input: {
          index: resolve(__dirname, "src/main/index.ts"),
          indexWorker: resolve(__dirname, "src/main/indexWorker.ts"),
        },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    resolve: { alias },
    build: {
      outDir: resolve(out, "preload"),
      rollupOptions: {
        output: { format: "cjs", entryFileNames: "[name].cjs" },
      },
    },
  },
  renderer: {
    root: resolve(__dirname, "src/renderer"),
    resolve: {
      // Deduplicate Mermaid's nested node_modules/katex against the top-level katex package.
      alias: { ...alias, "@editor": resolve(__dirname, "src/editor"), katex: resolve(__dirname, "node_modules/katex") },
    },
    plugins: [stripLegacyKatexFonts, svelte()],
    build: {
      target: "chrome140",
      outDir: resolve(out, "renderer"),
      // Two pages: the main window and the quick capture window (src/main/capture.ts).
      rollupOptions: {
        input: {
          index: resolve(__dirname, "src/renderer/index.html"),
          capture: resolve(__dirname, "src/renderer/capture.html"),
        },
      },
    },
  },
});
