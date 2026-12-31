// Builds and optionally launches the standalone Vitrine Desktop Electron app.
// Usage:
//   node scripts/desktop-app.mjs --build-only --out <dir>
//   node scripts/desktop-app.mjs [--out <dir>] [--profile <dir>] [--electron <path>]
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));

function argValue(flag) {
  const index = process.argv.indexOf(flag);
  if (index === -1) return undefined;
  return process.argv[index + 1];
}

export function findElectronExecutable(explicit) {
  if (explicit) return resolve(explicit);
  if (process.env.VITRINE_ELECTRON) return resolve(process.env.VITRINE_ELECTRON);
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const candidate = join(
      process.env.LOCALAPPDATA,
      "vitrine-tools",
      "electron",
      "node_modules",
      "electron",
      "dist",
      "electron.exe",
    );
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export async function buildDesktopApp(outDir) {
  const stage = await mkdtemp(join(root, ".desktop-build-"));
  try {
    await mkdir(outDir, { recursive: true });
    await mkdir(join(outDir, "web"), { recursive: true });

    // 1. Electron main process bundle (+ bundled copy-worker.mjs via Vite worker format)
    const external = [/^node:/, "electron"];
    await build({
      base: "./",
      configFile: false,
      publicDir: false,
      logLevel: "error",
      worker: {
        format: "es",
        rolldownOptions: { external, output: { entryFileNames: "copy-worker.mjs" } },
      },
      build: {
        target: "node22",
        outDir,
        emptyOutDir: false,
        minify: false,
        lib: {
          entry: join(root, "desktop", "host.mjs"),
          formats: ["es"],
          fileName: () => "main.mjs",
        },
        rolldownOptions: {
          external,
          output: { codeSplitting: false },
        },
      },
    });

    // 3. Sandboxed preload scripts
    await copyFile(join(root, "desktop", "preload.cjs"), join(outDir, "preload.cjs"));
    await copyFile(join(root, "desktop", "reader-preload.cjs"), join(outDir, "reader-preload.cjs"));

    // 4. Secondary offline disk reader window
    await build({
      configFile: false,
      publicDir: false,
      logLevel: "error",
      plugins: [react()],
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
      build: {
        outDir,
        emptyOutDir: false,
        minify: false,
        lib: {
          entry: join(root, "scripts", "offline-reader-fixture.jsx"),
          name: "mount",
          formats: ["iife"],
          fileName: () => "reader.js",
        },
      },
    });
    await writeFile(
      join(outDir, "reader.html"),
      `<!doctype html><html lang="en"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src blob:">
<title>Vitrine · Offline reader</title></head><body><main id="app"></main><script src="reader.js"></script></body></html>`,
    );

    // 5. Full Vitrine UI bundle (with offline gather stub for standalone desktop mode)
    await writeFile(
      join(stage, "index.html"),
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Vitrine Desktop</title></head><body><div id="root"></div><script type="module" src="./entry.tsx"></script></body></html>',
    );
    await writeFile(
      join(stage, "entry.tsx"),
      `import ${JSON.stringify(join(root, "src", "styles.css").replaceAll("\\", "/"))};
import { createRoot } from "react-dom/client";
import { CabinetApp } from "@/components/cabinet/app";
import { CabinetNotifications } from "@/components/cabinet/notifications";
createRoot(document.getElementById("root")!).render(<><CabinetApp /><CabinetNotifications /></>);
`,
    );
    await writeFile(
      join(stage, "gather-stub.ts"),
      `export const gatherPage = async () => { throw new Error("Remote web fetching is disabled in this offline desktop preview."); };\n`,
    );
    await build({
      root: stage,
      base: "./",
      configFile: false,
      logLevel: "error",
      resolve: {
        alias: [
          { find: "@/lib/gather.functions", replacement: join(stage, "gather-stub.ts") },
          { find: "@", replacement: join(root, "src") },
        ],
      },
      plugins: [tailwind(), react()],
      build: {
        outDir: join(outDir, "web"),
        emptyOutDir: true,
        rollupOptions: {
          input: join(stage, "index.html"),
        },
      },
    });
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 4 }).catch(() => {});
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const buildOnly = process.argv.includes("--build-only");
  const outArg = argValue("--out");
  const outDir = outArg
    ? resolve(outArg)
    : join(
        process.env.LOCALAPPDATA || tmpdir(),
        "VitrineDesktopPreview",
        "app",
      );
  await buildDesktopApp(outDir);
  if (buildOnly) {
    console.log("Built Vitrine Desktop bundle at", outDir);
  } else {
    const exe = findElectronExecutable(argValue("--electron"));
    if (!exe || !isAbsolute(exe) || !existsSync(exe)) {
      console.error(
        "Electron executable not found. Pass --electron <path> or install Electron outside the repo.",
      );
      process.exit(1);
    }
    const profileDir = argValue("--profile")
      ? resolve(argValue("--profile"))
      : join(process.env.LOCALAPPDATA || tmpdir(), "VitrineDesktopPreview", "profile");
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(
      exe,
      ["--user-data-dir=" + profileDir, join(outDir, "main.mjs")],
      { env, stdio: "inherit" },
    );
    const [code] = await once(child, "close");
    process.exit(code ?? 0);
  }
}
