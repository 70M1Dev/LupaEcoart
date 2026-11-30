// ==========================================
// Crea un usuario del panel de la tienda (o le resetea la clave)
// ==========================================
// Uso:
//   node scripts/crear-usuario.mjs <usuario> "<Nombre visible>" [--email <correo>] [--local]
//
// Genera una clave TEMPORAL al azar (tipo "k7mq-3xpa-hr2d"), guarda en D1 solo
// su hash (con sal) y la deja en .secretos/panel-<usuario>.txt (fuera de git)
// para pasársela a quien la vaya a usar. La clave nunca se muestra en pantalla.
// En el primer ingreso el panel obliga a elegir una clave propia.
//
// Se puede entrar con el usuario o con el correo. Si el usuario ya existe, le
// resetea la clave (la vieja deja de andar en todos los dispositivos) y vuelve
// a pedir el cambio; el correo solo se cambia si se pasa --email.

import { createHash, randomBytes, randomInt } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const local = args.includes('--local');
const positional = [];
let email = null;
for (let i = 0; i < args.length; i++) {
    if (args[i] === '--email') email = String(args[++i] || '').trim().toLowerCase();
    else if (!args[i].startsWith('--')) positional.push(args[i]);
}
const [username, name] = positional;

function usage(message) {
    if (message) console.error(message);
    console.error('Uso: node scripts/crear-usuario.mjs <usuario> "<Nombre visible>" [--email <correo>] [--local]');
    console.error('El usuario va en minúsculas, sin espacios (letras, números, punto, guion).');
    process.exit(1);
}

if (!username || !name || !/^[a-z0-9._-]{3,40}$/.test(username)) usage();
if (email !== null && !/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)) usage(`Correo inválido: ${email || '(vacío)'}`);

// Sin letras que se confunden (l, 1, o, 0, i). 12 al azar: alcanza para una
// clave que se usa una sola vez.
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const group = () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
const password = [group(), group(), group()].join('-');

const salt = randomBytes(16).toString('hex');
const hash = createHash('sha256').update(`${salt}:${password}`).digest('hex');
const sqlName = name.replace(/'/g, "''").slice(0, 100);
const sqlEmail = email ? `'${email}'` : 'NULL';
const now = new Date().toISOString();

const sql = `INSERT INTO users (username, email, name, salt, hash, role, active, must_change_password, date_created)
VALUES ('${username}', ${sqlEmail}, '${sqlName}', '${salt}', '${hash}', 'shop_manager', 1, 1, '${now}')
ON CONFLICT(username) DO UPDATE SET name = excluded.name, email = COALESCE(excluded.email, users.email),
    salt = excluded.salt, hash = excluded.hash, active = 1, must_change_password = 1;`;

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
    `Usuario: ${username}${email ? ` (o el correo ${email})` : ''}`,
    `Clave temporal: ${password}`,
    `Al entrar por primera vez, el panel pide elegir una clave nueva.`,
    `Creada: ${now}${local ? ' (base LOCAL de prueba)' : ''}`,
    '',
].join('\n'));

console.log(`Usuario "${username}" listo${local ? ' en la base local' : ''}. La clave temporal quedó en ${file}`);
