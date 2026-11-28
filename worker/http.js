// ==========================================
// HTTP: CORS, respuestas JSON y utilidades comunes
// ==========================================

export function allowedOrigins(env) {
    return (env.ALLOWED_ORIGINS || '')
        .split(',')
        .map(o => o.trim())
        .filter(Boolean);
}

export function zoneOf(pathname) {
    if (pathname === '/admin' || pathname.startsWith('/admin/')) return 'admin';
    if (pathname === '/store' || pathname.startsWith('/store/')) return 'store';
    if (pathname === '/custom' || pathname.startsWith('/custom/')) return 'custom';
    if (pathname.startsWith('/img/')) return 'img';
    if (pathname.startsWith('/mp/')) return 'mp';
    return 'public';
}

const CORS_BY_ZONE = {
    public: { methods: 'GET, OPTIONS', headers: 'Content-Type', expose: 'X-WP-Total, X-WP-TotalPages' },
    store: { methods: 'GET, POST, OPTIONS', headers: 'Content-Type, Cart-Token', expose: 'Cart-Token' },
    admin: { methods: 'GET, POST, PUT, DELETE, OPTIONS', headers: 'Authorization, Content-Type, Content-Disposition', expose: 'X-WP-Total, X-WP-TotalPages, Content-Disposition' },
    custom: { methods: 'POST, OPTIONS', headers: 'Content-Type, X-File-Name', expose: '' },
    img: { methods: 'GET, OPTIONS', headers: '', expose: '' },
    mp: { methods: 'GET, POST, OPTIONS', headers: 'Content-Type', expose: '' },
};

export function corsHeaders(request, env, zone) {
    const origin = request.headers.get('Origin') || '';
    const allowed = allowedOrigins(env);

    // Sin ALLOWED_ORIGINS configurado abrimos a todos (util mientras se prueba).
    const allowOrigin = allowed.length === 0
        ? '*'
        : (allowed.includes(origin) ? origin : allowed[0]);

    const byZone = CORS_BY_ZONE[zone] || CORS_BY_ZONE.public;
    return {
        'Access-Control-Allow-Origin': allowOrigin,
        'Access-Control-Allow-Methods': byZone.methods,
        'Access-Control-Allow-Headers': byZone.headers,
        'Access-Control-Expose-Headers': byZone.expose,
        'Access-Control-Max-Age': '600',
        'Vary': 'Origin',
    };
}

// Las zonas /store y /admin solo se usan desde los origenes propios. Sin Origin
// (curl, etc.) no hay navegador que proteger.
export function originRejected(request, env) {
    const origin = request.headers.get('Origin');
    const allowed = allowedOrigins(env);
    return Boolean(origin && allowed.length && !allowed.includes(origin));
}

export function json(data, status = 200, headers = {}) {
    return new Response(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json', ...headers },
    });
}

// Error con el mismo formato que usaba WooCommerce ({ code, message }) y el
// Worker viejo ({ error }): el frontend entiende los dos.
export function jsonError(message, status, headers = {}, code = '') {
    return json({ code: code || `lupa_error_${status}`, message, error: message, data: { status } }, status, { 'Cache-Control': 'no-store', ...headers });
}

// Error que corta el pedido y se convierte en respuesta con jsonError.
export class HttpError extends Error {
    constructor(message, status = 400, code = '', extra = undefined) {
        super(message);
        this.status = status;
        this.code = code;
        this.extra = extra;
    }
}

export function errorFrom(err, cors) {
    if (err instanceof HttpError) {
        const res = jsonError(err.message, err.status, cors, err.code);
        if (!err.extra) return res;
        return json({ code: err.code, message: err.message, error: err.message, data: { status: err.status, ...err.extra } }, err.status, { 'Cache-Control': 'no-store', ...cors });
    }
    throw err;
}

export function matchRoute(routes, pathname) {
    for (const route of routes) {
        const match = pathname.match(route.re);
        if (match) return { route, match };
    }
    return null;
}

export async function readJsonBody(request, maxBytes) {
    const length = Number(request.headers.get('Content-Length') || 0);
    if (length > maxBytes) throw new HttpError('Pedido demasiado grande', 413, 'lupa_too_large');
    const text = await request.text();
    if (text.length > maxBytes) throw new HttpError('Pedido demasiado grande', 413, 'lupa_too_large');
    if (!text) return {};
    try {
        const data = JSON.parse(text);
        return data && typeof data === 'object' ? data : {};
    } catch {
        throw new HttpError('El cuerpo del pedido no es JSON valido', 400, 'rest_invalid_json');
    }
}

export function nowIso() {
    return new Date().toISOString();
}

// Montos con dos decimales como los devolvia WooCommerce ("690.00").
export function money2(value) {
    const n = Number(value);
    return (Number.isFinite(n) ? n : 0).toFixed(2);
}

export function round2(value) {
    return Math.round((Number(value) || 0) * 100) / 100;
}

// Texto comparable: minusculas, sin tildes y sin espacios sobrantes (igual que wcNormalize).
export function normalize(text) {
    return String(text || '')
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
}

export function cleanText(value, max) {
    return String(value ?? '').replace(/\r\n?/g, '\n').trim().slice(0, max);
}

export function intParam(value, fallback, min, max) {
    const n = parseInt(value, 10);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

export function parseJson(text, fallback) {
    try {
        const value = JSON.parse(text);
        return value ?? fallback;
    } catch {
        return fallback;
    }
}
