import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin } from "vite";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/** Names the variable, never its value, as the server's config module does. */
function port(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) return parsed;
  throw new Error(`${name} must be a whole number from 1 to 65535`);
}

/** Puts each typeface's license beside its font files in the build, as ADR 0001 asks. */
const fontLicenses: Plugin = {
  name: "font-licenses",
  apply: "build",
  generateBundle() {
    for (const family of ["eb-garamond", "ibm-plex-mono", "inter"]) {
      this.emitFile({
        type: "asset",
        fileName: `assets/${family}-OFL.txt`,
        source: readFileSync(new URL(`../server/fonts/${family}/OFL.txt`, import.meta.url)),
      });
    }
  },
};

export default defineConfig(({ mode }) => {
  // Development only: the dev server proxies the API to the Selects server on PORT. Both
  // variables come from the shell or the repo's .env, as for the server.
  const env = loadEnv(mode, repoRoot, "");
  const serverPort = port("PORT", env.PORT, 3000);
  const webPort = port("WEB_PORT", env.WEB_PORT, 5173);

  return {
    plugins: [react(), tailwindcss(), fontLicenses],
    envDir: repoRoot,
    // The brand kit's favicon folder is the web app's public root (see brand/README.md).
    publicDir: fileURLToPath(new URL("../brand/favicon", import.meta.url)),
    resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
    server: {
      port: webPort,
      strictPort: true,
      proxy: { "/api": `http://localhost:${serverPort}` },
    },
  };
});
