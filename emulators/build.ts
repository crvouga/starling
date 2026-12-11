/**
 * Bundles the Worker. Every installed emulator becomes a lazily imported module, so a Durable
 * Object only evaluates the one it runs.
 */
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";

const root = import.meta.dirname;
const PREFIX = "mockingbird-service-";
/** Engines rather than HTTP emulators; src/engines.ts opens these itself. */
const DATABASES = ["postgres", "redis", "sqlite"];

interface Manifest {
  readonly mockingbird?: { readonly displayName?: string; readonly category?: string; readonly parity?: string };
}

const { dependencies } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  dependencies: Record<string, string>;
};
const names = readdirSync(join(root, "node_modules/@crvouga"))
  .filter((dir) => dir.startsWith(PREFIX) && `@crvouga/${dir}` in dependencies)
  .map((dir) => dir.slice(PREFIX.length))
  .sort();
const catalog = names.map((name) => {
  const path = join(root, "node_modules/@crvouga", PREFIX + name, "package.json");
  const about = (JSON.parse(readFileSync(path, "utf8")) as Manifest).mockingbird;
  return { name, title: about?.displayName ?? name, category: about?.category ?? "other", about: about?.parity ?? "" };
});
const loaders = names
  .filter((name) => !DATABASES.includes(name))
  .map((name) => `${JSON.stringify(name)}: () => import("@crvouga/${PREFIX}${name}")`);

rmSync(join(root, "dist"), { recursive: true, force: true });
await build({
  entryPoints: [join(root, "src/worker.ts")],
  outdir: join(root, "dist"),
  bundle: true,
  splitting: true,
  format: "esm",
  minify: true,
  target: "es2024",
  conditions: ["workerd", "worker", "browser"],
  external: ["cloudflare:workers"],
  logLevel: "warning",
  plugins: [
    {
      name: "catalog",
      setup(api) {
        api.onResolve({ filter: /^virtual:catalog$/ }, (args) => ({ path: args.path, namespace: "virtual" }));
        api.onLoad({ filter: /.*/, namespace: "virtual" }, () => ({
          resolveDir: root,
          contents: [
            `export const catalog = ${JSON.stringify(catalog)};`,
            `export const loaders = { ${loaders.join(", ")} };`,
            `export const bridge = ${JSON.stringify(readFileSync(join(root, "bridge.mjs"), "utf8"))};`,
          ].join("\n"),
        }));
      },
    },
  ],
});
