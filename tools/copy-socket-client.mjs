/**
 * Kopiert den echten Socket.io-Browser-Client aus server/node_modules nach
 * extension/lib/ (MV3 verbietet Remote-Code – die Lib muss lokal liegen).
 * Aufruf (nach `npm --prefix server install`): node tools/copy-socket-client.mjs
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const source = path.join(root, 'server/node_modules/socket.io/client-dist');
const target = path.join(root, 'extension/lib');

if (!existsSync(path.join(source, 'socket.io.min.js'))) {
  console.error('✖ socket.io ist nicht installiert. Erst ausführen: npm --prefix server install');
  process.exit(1);
}

mkdirSync(target, { recursive: true });
for (const file of ['socket.io.min.js', 'socket.io.min.js.map']) {
  copyFileSync(path.join(source, file), path.join(target, file));
}

const version = JSON.parse(readFileSync(path.join(root, 'server/node_modules/socket.io/package.json'), 'utf8')).version;
console.log(`✓ Socket.io-Client v${version} nach extension/lib/ kopiert`);
