// Bundles the table card (view code + the ext-apps View library) into ONE self-contained HTML file: the chat sandbox runs only
// inline scripts and styles, and loads nothing from the network. Run: node src/cards/build.mjs (gate.sh and the Docker build do).
import { build } from "esbuild";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const version = JSON.parse(readFileSync(path.join(here, "../../node_modules/@modelcontextprotocol/ext-apps/package.json"), "utf8")).version;
const r = await build({ entryPoints: [path.join(here, "card.ts")], bundle: true, format: "esm", minify: true, write: false, target: "es2022", logLevel: "error" });
const css = readFileSync(path.join(here, "card.css"), "utf8");
const js = r.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="ext-apps-version" content="${version}"><title>Rent Manager table</title><style>${css}</style></head>
<body><main id="root" aria-live="polite"><p class="note">Loading…</p></main><script type="module">${js}</script></body></html>`;
mkdirSync(path.join(here, "dist"), { recursive: true });
writeFileSync(path.join(here, "dist", "table-v3.html"), html);
console.log(`table-v3.html ${Math.round(html.length / 1024)} KB (ext-apps ${version})`);
