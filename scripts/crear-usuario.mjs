// ==========================================
// Crea (o renueva la clave de) un usuario del panel de la tienda
// ==========================================
// Uso:
//   node scripts/crear-usuario.mjs <usuario> "<Nombre visible>" [--local]
//
// Genera una clave al azar de 24 letras, guarda en D1 solo su hash (con sal)
// y deja la clave en .secretos/panel-<usuario>.txt (fuera de git) para
// pasársela a quien la vaya a usar. La clave nunca se muestra en pantalla.
// Si el usuario ya existe, le cambia la clave.

import { createHash, randomBytes, randomInt } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const local = args.includes('--local');
const [username, name] = args.filter(a => !a.startsWith('--'));

if (!username || !name || !/^[a-z0-9._-]{3,40}$/.test(username)) {
    console.error('Uso: node scripts/crear-usuario.mjs <usuario> "<Nombre visible>" [--local]');
    console.error('El usuario va en minúsculas, sin espacios (letras, números, punto, guion).');
    process.exit(1);
}

// Sin letras que se confunden (l, 1, o, 0, i).
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
let password = '';
for (let i = 0; i < 24; i++) password += ALPHABET[randomInt(ALPHABET.length)];

const salt = randomBytes(16).toString('hex');
const hash = createHash('sha256').update(`${salt}:${password}`).digest('hex');
const sqlName = name.replace(/'/g, "''").slice(0, 100);
const now = new Date().toISOString();

const sql = `INSERT INTO users (username, name, salt, hash, role, active, date_created)
VALUES ('${username}', '${sqlName}', '${salt}', '${hash}', 'shop_manager', 1, '${now}')
ON CONFLICT(username) DO UPDATE SET name = excluded.name, salt = excluded.salt, hash = excluded.hash, active = 1;`;

// El SQL va por archivo: en Windows npx corre por cmd y las comillas no sobreviven.
const dir = join(root, '.secretos');
mkdirSync(dir, { recursive: true });
const sqlFile = join(dir, 'tmp-usuario.sql');
writeFileSync(sqlFile, sql);
try {
    execFileSync('npx', ['wrangler', 'd1', 'execute', 'lupaecoart', local ? '--local' : '--remote', '--yes', '--file', sqlFile], {
        cwd: root,
        stdio: ['ignore', 'ignore', 'inherit'],
        shell: process.platform === 'win32',
    });
} finally {
    rmSync(sqlFile, { force: true });
}

const file = join(dir, `panel-${username}${local ? '-local' : ''}.txt`);
writeFileSync(file, [
    `Panel de la tienda: https://lupaecoart.site/admin`,
    `Usuario: ${username}`,
    `Clave: ${password}`,
    `Creada: ${now}${local ? ' (base LOCAL de prueba)' : ''}`,
    '',
].join('\n'));

console.log(`Usuario "${username}" listo${local ? ' en la base local' : ''}. La clave quedó en ${file}`);
