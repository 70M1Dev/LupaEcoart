// ==========================================
// CATALOGO: productos, categorias y fotos
// ==========================================
// Los productos salen de D1 con la misma forma que la REST API v3 de
// WooCommerce (los campos que usan la tienda y el panel), asi el frontend no
// tuvo que cambiar.

import { HttpError, cleanText, intParam, json, normalize, nowIso, parseJson } from './http.js';

export const PERSONALIZABLE_META = 'lupa_personalizable';
const MAX_IMAGES_PER_PRODUCT = 12;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

// ------------------------------------------
// Formato de salida
// ------------------------------------------

export function pricing(row) {
    const regular = parseFloat(row.regular_price) || 0;
    const sale = parseFloat(row.sale_price);
    const onSale = sale > 0 && sale < regular;
    return { regular, sale: onSale ? sale : null, price: onSale ? sale : regular, onSale };
}

export function stockStatusOf(row) {
    if (row.manage_stock) return (row.stock_quantity ?? 0) > 0 ? 'instock' : 'outofstock';
    return row.stock_status || 'instock';
}

// Unidades que se pueden comprar (Infinity = sin tope). Mismo criterio que wcStockLimit.
export function stockLimitOf(row) {
    if (row.status !== 'publish' || stockStatusOf(row) === 'outofstock') return 0;
    if (!(pricing(row).price > 0)) return 0;
    if (row.manage_stock) return Math.max(0, row.stock_quantity ?? 0);
    return Infinity;
}

export function imageUrl(origin, key) {
    return `${origin}/img/${key}`;
}

function priceText(n) {
    // WooCommerce devolvia "690" o "690.5", sin ceros de mas.
    return Number.isFinite(n) ? String(Math.round(n * 100) / 100) : '';
}

export function toProductJson(row, { origin, categories, relatedIds = [] }) {
    const p = pricing(row);
    const category = row.category_id ? categories.get(row.category_id) : null;
    const images = parseJson(row.images, []).map((img, i) => ({
        id: img.id,
        src: imageUrl(origin, img.key),
        thumbnail: imageUrl(origin, img.key),
        name: img.name || '',
        alt: '',
        position: i,
    }));

    return {
        id: row.id,
        name: row.name,
        type: 'simple',
        status: row.status,
        featured: Boolean(row.featured),
        description: row.description || '',
        short_description: '',
        price: priceText(p.price),
        regular_price: row.regular_price || '',
        sale_price: p.onSale ? row.sale_price : '',
        on_sale: p.onSale,
        purchasable: row.status === 'publish' && p.price > 0,
        manage_stock: Boolean(row.manage_stock),
        stock_quantity: row.manage_stock ? (row.stock_quantity ?? 0) : null,
        stock_status: stockStatusOf(row),
        backorders: 'no',
        backorders_allowed: false,
        sold_individually: false,
        categories: category ? [{ id: category.id, name: category.name, slug: category.slug }] : [],
        images,
        attributes: parseJson(row.attributes, []).map((a, i) => ({
            id: 0, name: a.name, position: i, visible: a.visible !== false, variation: false, options: a.options || [],
        })),
        meta_data: [{ id: 1, key: PERSONALIZABLE_META, value: row.personalizable ? 'yes' : 'no' }],
        related_ids: relatedIds,
        date_created: row.date_created,
        date_modified: row.date_modified,
    };
}

export async function loadCategories(env) {
    const { results } = await env.DB.prepare('SELECT id, slug, name, position FROM categories ORDER BY position, name').all();
    return new Map(results.map(c => [c.id, c]));
}

// ------------------------------------------
// Consultas
// ------------------------------------------

const STOCK_STATUS_SQL = `(CASE WHEN manage_stock = 1 THEN (CASE WHEN COALESCE(stock_quantity, 0) > 0 THEN 'instock' ELSE 'outofstock' END) ELSE stock_status END)`;

const ORDER_COLUMNS = { date: 'date_created', id: 'id', title: 'name', modified: 'date_modified' };

// params: URLSearchParams con los mismos nombres que la API de WooCommerce.
export async function queryProducts(env, params, { publicOnly }) {
    const where = [];
    const binds = [];

    if (publicOnly) {
        where.push(`status = 'publish'`);
    } else {
        const status = params.get('status');
        if (!status || status === 'any') {
            where.push(`status != 'trash'`);
        } else {
            where.push('status = ?');
            binds.push(status);
        }
    }

    const include = (params.get('include') || '')
        .split(',')
        .map(v => parseInt(v, 10))
        .filter(n => Number.isFinite(n) && n > 0)
        .slice(0, 100);
    if (params.has('include')) {
        if (!include.length) return { rows: [], total: 0, perPage: 10 };
        where.push(`id IN (${include.map(() => '?').join(',')})`);
        binds.push(...include);
    }

    const featured = params.get('featured');
    if (featured === 'true' || featured === '1') where.push('featured = 1');
    if (featured === 'false' || featured === '0') where.push('featured = 0');

    const category = (params.get('category') || '').trim();
    if (category) {
        if (/^\d+$/.test(category)) {
            where.push('category_id = ?');
            binds.push(Number(category));
        } else {
            where.push('category_id = (SELECT id FROM categories WHERE slug = ?)');
            binds.push(category);
        }
    }

    const search = normalize(params.get('search'));
    if (search) {
        where.push(`search_text LIKE ? ESCAPE '\\'`);
        binds.push(`%${search.replace(/[\\%_]/g, c => `\\${c}`)}%`);
    }

    const stockStatus = params.get('stock_status');
    if (['instock', 'outofstock', 'onbackorder'].includes(stockStatus)) {
        where.push(`${STOCK_STATUS_SQL} = ?`);
        binds.push(stockStatus);
    }

    const orderColumn = ORDER_COLUMNS[params.get('orderby')] || 'date_created';
    const direction = (params.get('order') || '').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const perPage = intParam(params.get('per_page'), 10, 1, 100);
    const page = intParam(params.get('page'), 1, 1, 10000);
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const [list, count] = await env.DB.batch([
        env.DB.prepare(`SELECT * FROM products ${whereSql} ORDER BY ${orderColumn} ${direction}, id ${direction} LIMIT ? OFFSET ?`)
            .bind(...binds, perPage, (page - 1) * perPage),
        env.DB.prepare(`SELECT COUNT(*) AS total FROM products ${whereSql}`).bind(...binds),
    ]);
    return { rows: list.results, total: count.results[0].total, perPage };
}

export async function getProductRow(env, id) {
    return env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
}

async function relatedIdsFor(env, row) {
    if (!row.category_id) return [];
    const { results } = await env.DB.prepare(
        `SELECT id FROM products WHERE status = 'publish' AND category_id = ? AND id != ? ORDER BY RANDOM() LIMIT 4`
    ).bind(row.category_id, row.id).all();
    return results.map(r => r.id);
}

function listResponse(rows, total, perPage, ctx, headers) {
    return json(rows.map(row => toProductJson(row, ctx)), 200, {
        'X-WP-Total': String(total),
        'X-WP-TotalPages': String(Math.max(1, Math.ceil(total / perPage))),
        ...headers,
    });
}

function categoriesJson(categories, counts) {
    return [...categories.values()].map(c => ({
        id: c.id, name: c.name, slug: c.slug, parent: 0, description: '', count: counts.get(c.id) || 0,
    }));
}

async function categoryCounts(env, publicOnly) {
    const { results } = await env.DB.prepare(
        `SELECT category_id, COUNT(*) AS n FROM products WHERE ${publicOnly ? `status = 'publish'` : `status != 'trash'`} GROUP BY category_id`
    ).all();
    return new Map(results.map(r => [r.category_id, r.n]));
}

// ------------------------------------------
// Catalogo publico: /products, /products/<id>, /products/categories
// ------------------------------------------

export async function handlePublicCatalog(request, env, url, cors) {
    if (request.method !== 'GET') throw new HttpError('Solo se permiten requests GET', 405);
    const origin = url.origin;
    const headers = { 'Cache-Control': 'no-cache', ...cors };

    if (url.pathname === '/products/categories') {
        const categories = await loadCategories(env);
        return json(categoriesJson(categories, await categoryCounts(env, true)), 200, headers);
    }

    if (url.pathname === '/products') {
        const categories = await loadCategories(env);
        const { rows, total, perPage } = await queryProducts(env, url.searchParams, { publicOnly: true });
        return listResponse(rows, total, perPage, { origin, categories }, headers);
    }

    const single = url.pathname.match(/^\/products\/(\d+)$/);
    if (single) {
        const row = await getProductRow(env, Number(single[1]));
        if (!row || row.status !== 'publish') {
            throw new HttpError('ID no valido.', 404, 'woocommerce_rest_product_invalid_id');
        }
        const categories = await loadCategories(env);
        return json(toProductJson(row, { origin, categories, relatedIds: await relatedIdsFor(env, row) }), 200, headers);
    }

    throw new HttpError(`Endpoint no permitido: ${url.pathname}`, 403);
}

// ------------------------------------------
// Fotos: /img/<key> (publico, cache largo: la key nunca cambia de contenido)
// ------------------------------------------

export async function handleImage(request, env, url) {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('Metodo no permitido', { status: 405 });
    }
    const match = url.pathname.match(/^\/img\/([0-9a-f-]{36})$/);
    if (!match || !env.IMAGES) return new Response('No existe', { status: 404 });

    const { value, metadata } = await env.IMAGES.getWithMetadata(`img:${match[1]}`, { type: 'stream', cacheTtl: 86400 });
    if (!value) return new Response('No existe', { status: 404 });

    return new Response(request.method === 'HEAD' ? null : value, {
        headers: {
            'Content-Type': (metadata && metadata.type) || 'image/jpeg',
            'Cache-Control': 'public, max-age=31536000, immutable',
            'X-Content-Type-Options': 'nosniff',
            'Access-Control-Allow-Origin': '*',
        },
    });
}

// ------------------------------------------
// Panel: productos y fotos
// ------------------------------------------

export async function adminListProducts(env, url, cors) {
    const categories = await loadCategories(env);
    const { rows, total, perPage } = await queryProducts(env, url.searchParams, { publicOnly: false });
    return listResponse(rows, total, perPage, { origin: url.origin, categories }, { 'Cache-Control': 'no-store', ...cors });
}

export async function adminCategories(env, cors) {
    const categories = await loadCategories(env);
    return json(categoriesJson(categories, await categoryCounts(env, false)), 200, { 'Cache-Control': 'no-store', ...cors });
}

export async function adminGetProduct(env, url, id, cors) {
    const row = await getProductRow(env, id);
    if (!row || row.status === 'trash') throw new HttpError('Producto no encontrado.', 404, 'woocommerce_rest_product_invalid_id');
    const categories = await loadCategories(env);
    return json(toProductJson(row, { origin: url.origin, categories }), 200, { 'Cache-Control': 'no-store', ...cors });
}

// HTML permitido en la descripcion: lo que arma el panel (parrafos y saltos)
// mas formato basico. Todo lo demas se quita.
const ALLOWED_TAGS = new Set(['p', 'br', 'strong', 'b', 'em', 'i', 'u', 'ul', 'ol', 'li', 'h2', 'h3', 'h4', 'a', 'span']);

export function sanitizeDescription(html) {
    let text = String(html || '').slice(0, 20000);
    text = text.replace(/<!--[\s\S]*?-->/g, '');
    text = text.replace(/<(script|style|iframe|object|embed|template|noscript)[\s\S]*?<\/\1\s*>/gi, '');
    return text.replace(/<\/?([a-zA-Z0-9]+)([^>]*)>/g, (tag, name, attrs) => {
        const lower = name.toLowerCase();
        if (!ALLOWED_TAGS.has(lower)) return '';
        if (tag.startsWith('</')) return `</${lower}>`;
        if (lower === 'a') {
            const m = attrs.match(/href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
            const href = (m ? (m[1] ?? m[2] ?? m[3] ?? '') : '').trim();
            if (/^(https?:|mailto:)/i.test(href)) {
                const safe = href.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
                return `<a href="${safe}" target="_blank" rel="noopener nofollow">`;
            }
            return '<a>';
        }
        return lower === 'br' ? '<br>' : `<${lower}>`;
    });
}

function toBool(value) {
    return value === true || value === 1 || value === '1' || value === 'true' || value === 'yes';
}

function priceInput(value, label) {
    const raw = String(value ?? '').trim().replace(',', '.');
    if (!raw) return '';
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0 || n > 100000000) throw new HttpError(`${label} no es valido.`, 400, 'rest_invalid_param');
    return String(Math.round(n * 100) / 100);
}

async function resolveImages(env, list) {
    if (!Array.isArray(list)) throw new HttpError('Fotos invalidas.', 400, 'rest_invalid_param');
    const ids = list.map(img => parseInt(img && img.id, 10)).filter(n => Number.isFinite(n) && n > 0);
    if (ids.length > MAX_IMAGES_PER_PRODUCT) throw new HttpError(`Maximo ${MAX_IMAGES_PER_PRODUCT} fotos por producto.`, 400, 'rest_invalid_param');
    if (!ids.length) return [];
    const { results } = await env.DB.prepare(`SELECT id, key, name FROM images WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all();
    const byId = new Map(results.map(r => [r.id, r]));
    return ids.map(id => {
        const img = byId.get(id);
        if (!img) throw new HttpError('Una de las fotos ya no existe. Volvé a subirla.', 400, 'rest_invalid_param');
        return { id: img.id, key: img.key, name: img.name };
    });
}

function cleanAttributes(list) {
    if (!Array.isArray(list)) throw new HttpError('Atributos invalidos.', 400, 'rest_invalid_param');
    return list.slice(0, 10).map(a => ({
        name: cleanText(a && a.name, 100),
        options: (Array.isArray(a && a.options) ? a.options : []).map(o => cleanText(o, 100)).filter(Boolean).slice(0, 50),
        visible: !(a && a.visible === false),
        variation: false,
    })).filter(a => a.name && a.options.length);
}

// Aplica sobre `row` los campos que vinieron en el body (POST completo o PUT parcial).
async function applyProductBody(env, row, body, categories) {
    const next = { ...row };

    if ('name' in body) next.name = cleanText(body.name, 200);
    if ('status' in body) {
        if (!['publish', 'draft', 'private'].includes(body.status)) throw new HttpError('Estado de producto no valido.', 400, 'rest_invalid_param');
        next.status = body.status;
    }
    if ('featured' in body) next.featured = toBool(body.featured) ? 1 : 0;
    if ('description' in body) next.description = sanitizeDescription(body.description);
    if ('regular_price' in body) next.regular_price = priceInput(body.regular_price, 'El precio');
    if ('sale_price' in body) next.sale_price = priceInput(body.sale_price, 'El precio de oferta');
    if ('manage_stock' in body) next.manage_stock = toBool(body.manage_stock) ? 1 : 0;
    if ('stock_quantity' in body) {
        const qty = body.stock_quantity === null ? null : parseInt(body.stock_quantity, 10);
        if (qty !== null && (!Number.isFinite(qty) || qty < 0 || qty > 1000000)) throw new HttpError('Las unidades no son validas.', 400, 'rest_invalid_param');
        next.stock_quantity = qty;
    }
    if ('stock_status' in body) {
        if (!['instock', 'outofstock', 'onbackorder'].includes(body.stock_status)) throw new HttpError('Estado de stock no valido.', 400, 'rest_invalid_param');
        next.stock_status = body.stock_status;
    }
    if ('categories' in body) {
        const first = Array.isArray(body.categories) && body.categories[0];
        const id = first ? parseInt(first.id, 10) : null;
        if (id && !categories.has(id)) throw new HttpError('La categoria no existe.', 400, 'rest_invalid_param');
        next.category_id = id || null;
    }
    if ('images' in body) next.images = JSON.stringify(await resolveImages(env, body.images));
    if ('attributes' in body) next.attributes = JSON.stringify(cleanAttributes(body.attributes));
    if ('meta_data' in body && Array.isArray(body.meta_data)) {
        const meta = body.meta_data.find(m => m && m.key === PERSONALIZABLE_META);
        if (meta) next.personalizable = meta.value === 'yes' ? 1 : 0;
    }

    if (!next.name) throw new HttpError('Poné un nombre al producto.', 400, 'rest_invalid_param');
    const p = pricing(next);
    if (!(p.regular > 0)) throw new HttpError('El precio tiene que ser mayor a 0.', 400, 'rest_invalid_param');
    const sale = parseFloat(next.sale_price);
    if (next.sale_price && !(sale > 0 && sale < p.regular)) {
        throw new HttpError('El precio de oferta tiene que ser menor que el precio normal.', 400, 'rest_invalid_param');
    }
    if (next.manage_stock && next.stock_quantity === null) next.stock_quantity = 0;

    next.search_text = normalize(next.name);
    next.date_modified = nowIso();
    return next;
}

const PRODUCT_FIELDS = ['name', 'search_text', 'status', 'featured', 'description', 'regular_price', 'sale_price', 'manage_stock',
    'stock_quantity', 'stock_status', 'category_id', 'images', 'attributes', 'personalizable', 'date_modified'];

export async function adminCreateProduct(env, url, body, cors) {
    const categories = await loadCategories(env);
    const now = nowIso();
    const blank = {
        name: '', status: 'publish', featured: 0, description: '', regular_price: '', sale_price: '', manage_stock: 0,
        stock_quantity: null, stock_status: 'instock', category_id: null, images: '[]', attributes: '[]', personalizable: 0,
        date_created: now,
    };
    const row = await applyProductBody(env, blank, body, categories);
    const fields = [...PRODUCT_FIELDS, 'date_created'];
    const result = await env.DB.prepare(
        `INSERT INTO products (${fields.join(', ')}) VALUES (${fields.map(() => '?').join(', ')})`
    ).bind(...fields.map(f => row[f] ?? null)).run();
    const saved = await getProductRow(env, result.meta.last_row_id);
    return json(toProductJson(saved, { origin: url.origin, categories }), 201, { 'Cache-Control': 'no-store', ...cors });
}

export async function adminUpdateProduct(env, url, id, body, cors) {
    const row = await getProductRow(env, id);
    if (!row || row.status === 'trash') throw new HttpError('Producto no encontrado.', 404, 'woocommerce_rest_product_invalid_id');
    const categories = await loadCategories(env);
    const next = await applyProductBody(env, row, body, categories);
    await env.DB.prepare(
        `UPDATE products SET ${PRODUCT_FIELDS.map(f => `${f} = ?`).join(', ')} WHERE id = ?`
    ).bind(...PRODUCT_FIELDS.map(f => next[f] ?? null), id).run();
    const saved = await getProductRow(env, id);
    return json(toProductJson(saved, { origin: url.origin, categories }), 200, { 'Cache-Control': 'no-store', ...cors });
}

// Como en WooCommerce sin force: pasa a la papelera (se recupera desde la base).
export async function adminDeleteProduct(env, url, id, cors) {
    const row = await getProductRow(env, id);
    if (!row || row.status === 'trash') throw new HttpError('Producto no encontrado.', 404, 'woocommerce_rest_product_invalid_id');
    await env.DB.prepare(`UPDATE products SET status = 'trash', date_modified = ? WHERE id = ?`).bind(nowIso(), id).run();
    const categories = await loadCategories(env);
    return json(toProductJson({ ...row, status: 'trash' }, { origin: url.origin, categories }), 200, { 'Cache-Control': 'no-store', ...cors });
}

export async function adminUploadImage(request, env, url, cors) {
    if (!env.IMAGES) throw new HttpError('El Worker no tiene configurado el almacenamiento de fotos (IMAGES).', 503);
    const type = (request.headers.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
    if (!IMAGE_TYPES.includes(type)) throw new HttpError('Formato de foto no permitido. Usá JPG, PNG, WebP o GIF.', 415, 'rest_upload_invalid_type');

    const length = Number(request.headers.get('Content-Length') || 0);
    if (length > MAX_IMAGE_BYTES) throw new HttpError('La foto es demasiado grande (maximo 10 MB).', 413);
    const data = await request.arrayBuffer();
    if (!data.byteLength) throw new HttpError('La foto esta vacia.', 400);
    if (data.byteLength > MAX_IMAGE_BYTES) throw new HttpError('La foto es demasiado grande (maximo 10 MB).', 413);

    const disposition = request.headers.get('Content-Disposition') || '';
    const name = cleanText((disposition.match(/filename="?([^";]+)"?/i) || [])[1] || 'foto', 120).replace(/[\\/\r\n]/g, '_');

    const key = crypto.randomUUID();
    await env.IMAGES.put(`img:${key}`, data, { metadata: { type, name, size: data.byteLength } });
    const result = await env.DB.prepare('INSERT INTO images (key, name, type, size, date_created) VALUES (?, ?, ?, ?, ?)')
        .bind(key, name, type, data.byteLength, nowIso()).run();

    return json({
        id: result.meta.last_row_id,
        source_url: imageUrl(url.origin, key),
        mime_type: type,
        media_details: { filesize: data.byteLength },
    }, 201, { 'Cache-Control': 'no-store', ...cors });
}
