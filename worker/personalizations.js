// ==========================================
// PERSONALIZACIONES (Workers KV, binding CUSTOM_FILES)
// ==========================================
// 1. El cliente sube el archivo desde la ficha (/custom/upload) y queda como
//    file:<id> con vencimiento corto: si nunca compra, se borra solo.
// 2. En el checkout el frontend manda lupa_personalizations; cuando se crea
//    el pedido se guarda order:<id> con los textos y los archivos pasan a
//    vencer en PERSONALIZATION_ORDER_TTL.
// 3. El panel los lee y descarga (/admin/orders/<id>/…); al marcar el pedido
//    como completado, cancelado o reembolsado se borra todo. El vencimiento
//    largo es solo el respaldo para pedidos que nunca se cierran desde el panel.

import { HttpError, allowedOrigins, cleanText, json } from './http.js';

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const PERSONALIZATION_UPLOAD_TTL = 7 * 24 * 60 * 60;
const PERSONALIZATION_ORDER_TTL = 180 * 24 * 60 * 60;
export const PERSONALIZATION_FINAL_STATUSES = ['completed', 'cancelled', 'refunded'];
const PERSONALIZATION_MAX_TEXT = 1000;
const PERSONALIZATION_MAX_ITEMS = 20;
const PERSONALIZATION_MAX_FILES = 10;         // por pedido
const PERSONALIZATION_MAX_ITEM_FILES = 3;     // por producto (mismo tope que la ficha)
// Fotos, PDF y formatos vectoriales habituales para grabado y corte laser.
const PERSONALIZATION_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'heic', 'heif', 'pdf', 'svg', 'ai', 'eps', 'dxf', 'cdr'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function fileExtension(name) {
    const match = String(name || '').toLowerCase().match(/\.([a-z0-9]+)$/);
    return match ? match[1] : '';
}

export async function handleCustomUpload(request, env, url, cors) {
    // Sube cualquiera sin iniciar sesion: por lo menos que venga de la tienda.
    const origin = request.headers.get('Origin');
    const allowed = allowedOrigins(env);
    if (allowed.length && !allowed.includes(origin)) throw new HttpError('Origen no permitido', 403);
    if (url.pathname !== '/custom/upload') throw new HttpError(`Endpoint no permitido: ${url.pathname}`, 403);
    if (request.method !== 'POST') throw new HttpError(`Metodo no permitido: ${request.method}`, 405);
    if (!env.CUSTOM_FILES) throw new HttpError('La tienda todavia no acepta archivos de personalizacion', 503);

    let name = '';
    try { name = decodeURIComponent(request.headers.get('X-File-Name') || ''); } catch { /* nombre invalido */ }
    name = name.replace(/[\\/\r\n"]/g, '_').trim().slice(-120) || 'archivo';
    if (!PERSONALIZATION_EXTENSIONS.includes(fileExtension(name))) {
        throw new HttpError(`Tipo de archivo no permitido. Usá: ${PERSONALIZATION_EXTENSIONS.join(', ')}`, 415);
    }

    const length = Number(request.headers.get('Content-Length') || 0);
    if (length > MAX_UPLOAD_BYTES) throw new HttpError('El archivo es demasiado grande (maximo 10 MB)', 413);
    const data = await request.arrayBuffer();
    if (!data.byteLength) throw new HttpError('El archivo esta vacio', 400);
    if (data.byteLength > MAX_UPLOAD_BYTES) throw new HttpError('El archivo es demasiado grande (maximo 10 MB)', 413);

    const id = crypto.randomUUID();
    const type = (request.headers.get('Content-Type') || 'application/octet-stream').slice(0, 100);
    await env.CUSTOM_FILES.put(`file:${id}`, data, {
        expirationTtl: PERSONALIZATION_UPLOAD_TTL,
        metadata: { name, type, size: data.byteLength },
    });

    return json({ id, name, size: data.byteLength }, 201, { 'Cache-Control': 'no-store', ...cors });
}

// Valida lo que manda el checkout y comprueba que los archivos sigan subidos.
// Lanza con un mensaje para el cliente si algo no cierra.
export async function readPersonalizations(env, raw) {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || raw.length > PERSONALIZATION_MAX_ITEMS) {
        throw new HttpError('Personalizaciones invalidas', 400);
    }

    const items = raw.map(item => ({
        product_id: parseInt(item && item.product_id, 10) || 0,
        name: cleanText(item && item.name, 200),
        size: cleanText(item && item.size, 60),
        quantity: Math.max(1, parseInt(item && item.quantity, 10) || 1),
        text: cleanText(item && item.text, PERSONALIZATION_MAX_TEXT),
        fileIds: Array.isArray(item && item.files) ? item.files.map(String) : [],
    })).filter(item => item.text || item.fileIds.length);

    const fileIds = items.flatMap(item => item.fileIds);
    if (!items.length) return [];
    if (fileIds.length > PERSONALIZATION_MAX_FILES || items.some(item => item.fileIds.length > PERSONALIZATION_MAX_ITEM_FILES)) {
        throw new HttpError('Demasiados archivos de personalizacion', 400);
    }
    if (fileIds.length && !env.CUSTOM_FILES) throw new HttpError('La tienda todavia no acepta archivos de personalizacion', 503);

    for (const item of items) {
        item.files = [];
        for (const id of item.fileIds) {
            if (!UUID_RE.test(id)) throw new HttpError('Archivo de personalizacion invalido', 400);
            const { value, metadata } = await env.CUSTOM_FILES.getWithMetadata(`file:${id}`, 'stream');
            if (!value) {
                throw new HttpError(`El archivo de personalizacion de "${item.name}" venció. Volvé a agregar el producto al carrito con el archivo.`, 400);
            }
            await value.cancel();
            item.files.push({ id, name: (metadata && metadata.name) || 'archivo', type: (metadata && metadata.type) || '', size: (metadata && metadata.size) || 0 });
        }
        delete item.fileIds;
    }
    return items;
}

export async function savePersonalizations(env, orderId, items) {
    // Los archivos pasan al vencimiento largo y quedan atados al pedido.
    for (const file of items.flatMap(item => item.files)) {
        const key = `file:${file.id}`;
        const { value, metadata } = await env.CUSTOM_FILES.getWithMetadata(key, 'stream');
        if (!value) continue;
        await env.CUSTOM_FILES.put(key, value, {
            expirationTtl: PERSONALIZATION_ORDER_TTL,
            metadata: { ...(metadata || {}), order: orderId },
        });
    }
    await env.CUSTOM_FILES.put(`order:${orderId}`, JSON.stringify({ created: new Date().toISOString(), items }), {
        expirationTtl: PERSONALIZATION_ORDER_TTL,
    });
}

export async function deletePersonalizations(env, orderId) {
    if (!env.CUSTOM_FILES) return;
    const record = await env.CUSTOM_FILES.get(`order:${orderId}`, 'json');
    if (!record) return;
    for (const file of (record.items || []).flatMap(item => item.files || [])) {
        await env.CUSTOM_FILES.delete(`file:${file.id}`);
    }
    await env.CUSTOM_FILES.delete(`order:${orderId}`);
}

// /admin/orders/<id>/personalizations y /admin/orders/<id>/files/<uuid>
// (el usuario ya viene autenticado y el pedido ya se verifico que existe).
export async function adminPersonalizations(env, orderId, fileId, cors) {
    if (!env.CUSTOM_FILES) throw new HttpError('Personalizaciones no configuradas en el Worker', 503);
    const record = await env.CUSTOM_FILES.get(`order:${orderId}`, 'json');

    if (!fileId) return json(record || { items: [] }, 200, { 'Cache-Control': 'no-store', ...cors });

    const listed = record && (record.items || []).some(item => (item.files || []).some(f => f.id === fileId));
    const { value, metadata } = listed
        ? await env.CUSTOM_FILES.getWithMetadata(`file:${fileId}`, 'stream')
        : { value: null, metadata: null };
    if (!value) throw new HttpError('El archivo ya no existe', 404);

    const name = (metadata && metadata.name) || 'archivo';
    return new Response(value, {
        headers: {
            // Siempre como descarga: nunca se abre un archivo del cliente en el panel.
            'Content-Type': 'application/octet-stream',
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-store',
            ...cors,
        },
    });
}
