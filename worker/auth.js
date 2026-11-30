// ==========================================
// LOGIN DEL PANEL
// ==========================================
// El panel manda en cada pedido "Authorization: Basic usuario:clave", igual que
// antes con la contraseña de aplicacion de WordPress. Se entra con el usuario o
// con el correo.
//
// scripts/crear-usuario.mjs genera una clave TEMPORAL y marca
// must_change_password: hasta que la persona elige la suya en el panel, el
// Worker solo deja usar /admin/me y /admin/me/password (ver index.js).
//
// El hash es SHA-256 con sal: un hash lento no entra en los 10 ms de CPU del
// plan gratis de Workers, y se paga en cada pedido. Por eso la clave nueva
// tiene un largo minimo.

import { HttpError } from './http.js';

export const MIN_PASSWORD_LENGTH = 10;
const MAX_PASSWORD_LENGTH = 200;

export async function sha256Hex(text) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function randomHex(bytes) {
    return [...crypto.getRandomValues(new Uint8Array(bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
}

// Como las claves de aplicacion de WordPress: los espacios no cuentan. Se
// aplica igual al guardar y al entrar, asi una frase con espacios anda.
function withoutSpaces(text) {
    return text.replace(/\s+/g, '');
}

function decodeBasic(header) {
    if (!header.startsWith('Basic ')) return null;
    try {
        const binary = atob(header.slice(6).trim());
        const text = new TextDecoder().decode(Uint8Array.from(binary, c => c.charCodeAt(0)));
        const sep = text.indexOf(':');
        if (sep < 1) return null;
        return {
            username: text.slice(0, sep).trim().toLowerCase(),
            password: withoutSpaces(text.slice(sep + 1)),
        };
    } catch {
        return null;
    }
}

// Devuelve el usuario o null.
export async function authenticate(request, env) {
    const creds = decodeBasic(request.headers.get('Authorization') || '');
    if (!creds || !creds.password || creds.username.length > 100) return null;

    const user = await env.DB.prepare(`SELECT id, username, email, name, salt, hash, role, must_change_password
        FROM users WHERE (username = ?1 OR email = ?1) AND active = 1`)
        .bind(creds.username).first();
    // Se calcula el hash aunque el usuario no exista: misma demora en los dos casos.
    const hash = await sha256Hex(`${user ? user.salt : 'sin-usuario'}:${creds.password}`);
    if (!user || !constantTimeEqual(hash, user.hash)) return null;
    return user;
}

// POST /admin/me/password { password }. Ya viene autenticado con la clave actual.
export async function changePassword(env, user, body) {
    const password = typeof body.password === 'string' ? withoutSpaces(body.password) : '';
    if (password.length < MIN_PASSWORD_LENGTH) {
        throw new HttpError(`La clave nueva tiene que tener al menos ${MIN_PASSWORD_LENGTH} caracteres (sin contar espacios).`, 400, 'lupa_password_too_short');
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
        throw new HttpError('La clave nueva es demasiado larga.', 400, 'lupa_password_too_long');
    }
    const lower = password.toLowerCase();
    if (lower === user.username || (user.email && lower === user.email)) {
        throw new HttpError('La clave no puede ser tu usuario ni tu correo.', 400, 'lupa_password_weak');
    }
    if (constantTimeEqual(await sha256Hex(`${user.salt}:${password}`), user.hash)) {
        throw new HttpError('La clave nueva tiene que ser distinta de la que usaste para entrar.', 400, 'lupa_password_reused');
    }

    const salt = randomHex(16);
    const hash = await sha256Hex(`${salt}:${password}`);
    await env.DB.prepare('UPDATE users SET salt = ?, hash = ?, must_change_password = 0 WHERE id = ?')
        .bind(salt, hash, user.id).run();
    return { ...user, salt, hash, must_change_password: 0 };
}

export function userJson(user) {
    return {
        id: user.id,
        name: user.name,
        slug: user.username,
        roles: [user.role || 'shop_manager'],
        must_change_password: Boolean(user.must_change_password),
    };
}
