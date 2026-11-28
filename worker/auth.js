// ==========================================
// LOGIN DEL PANEL
// ==========================================
// El panel manda en cada pedido "Authorization: Basic usuario:clave", igual que
// antes con la contraseña de aplicacion de WordPress. La clave la genera
// scripts/crear-usuario.mjs (24 letras al azar, ~120 bits): con esa entropia
// alcanza un SHA-256 con sal, y no hay que pagar un hash lento en cada pedido
// (el plan gratis de Workers da 10 ms de CPU).

export async function sha256Hex(text) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function constantTimeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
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
            // Como las claves de aplicacion de WordPress: los espacios no cuentan.
            password: text.slice(sep + 1).replace(/\s+/g, ''),
        };
    } catch {
        return null;
    }
}

// Devuelve el usuario o null.
export async function authenticate(request, env) {
    const creds = decodeBasic(request.headers.get('Authorization') || '');
    if (!creds || !creds.password || creds.username.length > 60) return null;

    const user = await env.DB.prepare('SELECT id, username, name, salt, hash, role FROM users WHERE username = ? AND active = 1')
        .bind(creds.username).first();
    // Se calcula el hash aunque el usuario no exista: misma demora en los dos casos.
    const hash = await sha256Hex(`${user ? user.salt : 'sin-usuario'}:${creds.password}`);
    if (!user || !constantTimeEqual(hash, user.hash)) return null;
    return user;
}

export function userJson(user) {
    return { id: user.id, name: user.name, slug: user.username, roles: [user.role || 'shop_manager'] };
}
