/**
 * Rebuild prebuilt MCP App artifacts into `plugin/server/mcp-server.mjs` and `plugin/ui/app.html`.
 * Usage:
 *   cd plugin/src && npm install && node build.mjs
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = join(__dirname, '..');

mkdirSync(join(PLUGIN_DIR, 'server'), { recursive: true });
mkdirSync(join(PLUGIN_DIR, 'ui'), { recursive: true });

// 1. Keep server/engine.mjs as a thin shim to ../lib/dashboard-engine.mjs
writeFileSync(
  join(PLUGIN_DIR, 'server', 'engine.mjs'),
  "export * from '../lib/dashboard-engine.mjs';\n",
  'utf8'
);

// 2. Bundle MCP server with official @modelcontextprotocol/sdk, keeping ./engine.mjs external
await esbuild.build({
  entryPoints: [join(__dirname, 'mcp-server.mjs')],
  outfile: join(PLUGIN_DIR, 'server', 'mcp-server.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  external: ['./engine.mjs', 'node:sqlite'],
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);"
  }
});

// 3. Bundle frontend MCP App UI with official @modelcontextprotocol/ext-apps into self-contained HTML
const uiBundle = await esbuild.build({
  entryPoints: [join(__dirname, 'app-client.mjs')],
  bundle: true,
  write: false,
  platform: 'browser',
  target: 'es2022',
  format: 'esm',
  minify: true
});

const bundledJs = uiBundle.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const templateHtml = readFileSync(join(__dirname, 'app.template.html'), 'utf8');
const finalHtml = templateHtml.replace('/*__APP_BUNDLE__*/', () => bundledJs);
writeFileSync(join(PLUGIN_DIR, 'ui', 'app.html'), finalHtml, 'utf8');

console.log(`Built plugin artifacts into ${PLUGIN_DIR}`);
console.log(`ui/app.html size: ${(Buffer.byteLength(finalHtml, 'utf8') / 1024).toFixed(1)} KB`);
