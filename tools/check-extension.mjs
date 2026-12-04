/**
 * Statische Prüfung der Extension:
 *  - manifest.json ist gültiges MV3 und alle referenzierten Dateien existieren
 *  - alle JS-Dateien sind syntaktisch korrekt
 *  - die gebündelte Socket.io-Client-Lib passt zur Server-Version
 *  - keine innerHTML-Zuweisungen in Content-Scripts (Trusted-Types-sicher)
 * Aufruf: node tools/check-extension.mjs
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const ext = path.join(root, 'extension');
const errors = [];
const ok = (message) => console.log(`✓ ${message}`);
const fail = (message) => errors.push(message);

const manifest = JSON.parse(readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
if (manifest.manifest_version !== 3) fail('manifest_version muss 3 sein');
for (const permission of ['storage', 'activeTab', 'scripting']) {
  if (!manifest.permissions?.includes(permission)) fail(`Permission fehlt: ${permission}`);
}
for (const host of ['*://*.netflix.com/*', '*://*.amazon.de/*', '*://*.primevideo.com/*']) {
  if (!manifest.host_permissions?.includes(host)) fail(`Host-Permission fehlt: ${host}`);
}

const referenced = new Set([
  manifest.background?.service_worker,
  manifest.action?.default_popup,
  ...Object.values(manifest.icons || {}),
  ...Object.values(manifest.action?.default_icon || {}),
  ...(manifest.content_scripts || []).flatMap((entry) => [...(entry.js || []), ...(entry.css || [])]),
  ...(manifest.web_accessible_resources || []).flatMap((entry) => entry.resources || []),
  'lib/socket.io.min.js',
  'popup.js',
  'popup.css',
]);
for (const file of referenced) {
  if (!file) continue;
  if (!existsSync(path.join(ext, file))) fail(`Datei fehlt: extension/${file}`);
}
ok(`Manifest V3 gültig, ${referenced.size} referenzierte Dateien vorhanden`);

const jsFiles = readdirSync(ext).filter((file) => file.endsWith('.js'));
for (const file of jsFiles) {
  const code = readFileSync(path.join(ext, file), 'utf8');
  try {
    new vm.Script(code, { filename: file });
  } catch (error) {
    fail(`Syntaxfehler in ${file}: ${error.message}`);
  }
}
ok(`Syntax geprüft: ${jsFiles.join(', ')}`);

const background = readFileSync(path.join(ext, 'background.js'), 'utf8');
const imported = [...background.matchAll(/importScripts\(['"]([^'"]+)['"]\)/g)].map((match) => match[1]);
for (const file of imported) if (!existsSync(path.join(ext, file))) fail(`importScripts-Datei fehlt: ${file}`);
ok(`importScripts: ${imported.join(', ')}`);

const lib = readFileSync(path.join(ext, 'lib/socket.io.min.js'), 'utf8');
const libVersion = lib.match(/Socket\.IO v([\d.]+)/)?.[1];
const serverPkg = path.join(root, 'server/node_modules/socket.io/package.json');
if (existsSync(serverPkg)) {
  const serverVersion = JSON.parse(readFileSync(serverPkg, 'utf8')).version;
  if (libVersion !== serverVersion) fail(`Client-Lib v${libVersion} ≠ Server v${serverVersion} – tools/copy-socket-client.mjs ausführen`);
  else ok(`Socket.io-Client v${libVersion} passt zur Server-Version`);
} else {
  ok(`Socket.io-Client v${libVersion} gebündelt (Server-Pakete nicht installiert, Versionsabgleich übersprungen)`);
}

for (const file of ['content.js']) {
  const code = readFileSync(path.join(ext, file), 'utf8');
  if (/\.innerHTML\s*=/.test(code)) fail(`${file} nutzt innerHTML (bricht bei Trusted Types)`);
}
ok('Content-Script baut DOM ohne innerHTML');

if (errors.length) {
  console.error(`\n✖ ${errors.length} Problem(e):`);
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}
console.log('\nAlles in Ordnung.');
