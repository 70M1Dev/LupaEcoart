// ==========================================
// PEDIDOS: formato, stock y cambios de estado
// ==========================================

import { HttpError, intParam, json, money2, normalize, nowIso, parseJson } from './http.js';
import { PERSONALIZATION_FINAL_STATUSES, deletePersonalizations } from './personalizations.js';

export const ORDER_STATUSES = ['pending', 'on-hold', 'processing', 'completed', 'cancelled', 'refunded', 'failed'];
// Estados en los que el pedido tiene el stock tomado y en los que lo devuelve.
const HOLDS_STOCK = ['pending', 'on-hold', 'processing', 'completed'];
const RELEASES_STOCK = ['cancelled', 'failed', 'refunded'];

export const PAYMENT_TITLES = {
    'woo-mercado-pago-basic': 'Mercado Pago',
    bacs: 'Transferencia bancaria',
    cod: 'Coordinar por WhatsApp',
};

// Formato de la REST API v3 de WooCommerce (lo que usan el panel y el aviso).
export function toOrderJson(row) {
    const items = parseJson(row.line_items, []);
    return {
        id: row.id,
        number: String(row.id),
        status: row.status,
        currency: 'UYU',
        date_created: row.date_created,
        date_modified: row.date_modified,
        date_paid: row.date_paid || null,
        payment_method: row.payment_method,
        payment_method_title: row.payment_method_title,
        billing: parseJson(row.billing, {}),
        shipping: parseJson(row.shipping, {}),
        customer_note: row.customer_note || '',
        line_items: items.map((item, i) => ({
            id: i + 1,
            product_id: item.product_id,
            name: item.name,
            quantity: item.quantity,
            price: Number(item.price) || 0,
            subtotal: money2(item.subtotal),
            total: money2(item.total),
        })),
        shipping_lines: [{ id: 1, method_id: 'a_coordinar', method_title: 'Envío a coordinar', total: '0.00' }],
        coupon_lines: row.coupon_code ? [{ id: 1, code: row.coupon_code.toLowerCase(), discount: money2(row.discount_total) }] : [],
        discount_total: money2(row.discount_total),
        shipping_total: '0.00',
        total: money2(row.total),
    };
}

export async function getOrderRow(env, id) {
    return env.DB.prepare('SELECT * FROM orders WHERE id = ?').bind(id).first();
}

export function orderSearchText(id, billing) {
    return normalize([id, billing.first_name, billing.last_name, billing.email, billing.phone].filter(Boolean).join(' '));
}

// ------------------------------------------
// Stock
// ------------------------------------------

function stockStatements(env, items, sign) {
    const now = nowIso();
    return items.map(item => env.DB.prepare(
        `UPDATE products SET stock_quantity = MAX(0, COALESCE(stock_quantity, 0) ${sign > 0 ? '+' : '-'} ?), date_modified = ?
         WHERE id = ? AND manage_stock = 1`
    ).bind(item.quantity, now, item.product_id));
}

// Toma el stock de un pedido nuevo solo si alcanza para todo: si un producto
// quedo corto, devuelve lo que ya se desconto y avisa cual fue.
export async function reserveStock(env, items) {
    const now = nowIso();
    const results = await env.DB.batch(items.map(item => env.DB.prepare(
        `UPDATE products SET stock_quantity = stock_quantity - ?, date_modified = ?
         WHERE id = ? AND manage_stock = 1 AND COALESCE(stock_quantity, 0) >= ?`
    ).bind(item.quantity, now, item.product_id, item.quantity)));

    const failed = items.filter((item, i) => item.manage_stock && results[i].meta.changes === 0);
    if (!failed.length) return null;

    const done = items.filter((item, i) => item.manage_stock && results[i].meta.changes > 0);
    if (done.length) await env.DB.batch(stockStatements(env, done, +1));
    return failed[0];
}

// Cambia el estado de un pedido y mueve el stock como hacia WooCommerce:
// cancelado / fallido / reembolsado lo devuelve; volver a un estado activo lo
// vuelve a descontar. Devuelve la fila actualizada.
export async function setOrderStatus(env, ctx, row, status, extra = {}) {
    if (!ORDER_STATUSES.includes(status)) throw new HttpError('Estado de pedido no valido.', 400, 'rest_invalid_param');

    const items = parseJson(row.line_items, []);
    const statements = [];
    let stockReduced = row.stock_reduced;
    if (row.stock_reduced && RELEASES_STOCK.includes(status)) {
        statements.push(...stockStatements(env, items, +1));
        stockReduced = 0;
    } else if (!row.stock_reduced && HOLDS_STOCK.includes(status)) {
        statements.push(...stockStatements(env, items, -1));
        stockReduced = 1;
    }

    let datePaid = row.date_paid;
    if (!datePaid && (status === 'completed' || (status === 'processing' && row.payment_method !== 'cod'))) {
        datePaid = nowIso();
    }

    const fields = { status, stock_reduced: stockReduced, date_paid: datePaid, date_modified: nowIso(), ...extra };
    const keys = Object.keys(fields);
    statements.push(env.DB.prepare(`UPDATE orders SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`)
        .bind(...keys.map(k => fields[k]), row.id));
    await env.DB.batch(statements);

    if (PERSONALIZATION_FINAL_STATUSES.includes(status)) {
        const cleanup = deletePersonalizations(env, row.id).catch(err =>
            console.error(`No se borraron las personalizaciones del pedido ${row.id}: ${err.message}`));
        if (ctx) ctx.waitUntil(cleanup);
        else await cleanup;
    }
    return { ...row, ...fields };
}

// ------------------------------------------
// Panel
// ------------------------------------------

export async function adminListOrders(env, url, cors) {
    const params = url.searchParams;
    const where = [];
    const binds = [];

    const status = params.get('status');
    if (status && status !== 'any') {
        const list = status.split(',').filter(s => ORDER_STATUSES.includes(s));
        if (!list.length) return json([], 200, { 'X-WP-Total': '0', 'X-WP-TotalPages': '1', 'Cache-Control': 'no-store', ...cors });
        where.push(`status IN (${list.map(() => '?').join(',')})`);
        binds.push(...list);
    }

    const search = normalize(params.get('search')).replace(/^#/, '');
    if (search) {
        where.push(`search_text LIKE ? ESCAPE '\\'`);
        binds.push(`%${search.replace(/[\\%_]/g, c => `\\${c}`)}%`);
    }

    const direction = (params.get('order') || '').toLowerCase() === 'asc' ? 'ASC' : 'DESC';
    const perPage = intParam(params.get('per_page'), 10, 1, 100);
    const page = intParam(params.get('page'), 1, 1, 10000);
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const [list, count] = await env.DB.batch([
        env.DB.prepare(`SELECT * FROM orders ${whereSql} ORDER BY date_created ${direction}, id ${direction} LIMIT ? OFFSET ?`)
            .bind(...binds, perPage, (page - 1) * perPage),
        env.DB.prepare(`SELECT COUNT(*) AS total FROM orders ${whereSql}`).bind(...binds),
    ]);
    const total = count.results[0].total;
    return json(list.results.map(toOrderJson), 200, {
        'X-WP-Total': String(total),
        'X-WP-TotalPages': String(Math.max(1, Math.ceil(total / perPage))),
        'Cache-Control': 'no-store',
        ...cors,
    });
}

export async function adminGetOrder(env, id, cors) {
    const row = await getOrderRow(env, id);
    if (!row) throw new HttpError('Pedido no encontrado.', 404, 'woocommerce_rest_shop_order_invalid_id');
    return json(toOrderJson(row), 200, { 'Cache-Control': 'no-store', ...cors });
}

export async function adminUpdateOrder(env, ctx, id, body, cors) {
    const row = await getOrderRow(env, id);
    if (!row) throw new HttpError('Pedido no encontrado.', 404, 'woocommerce_rest_shop_order_invalid_id');
    if (!body.status || body.status === row.status) return json(toOrderJson(row), 200, { 'Cache-Control': 'no-store', ...cors });
    const updated = await setOrderStatus(env, ctx, row, body.status);
    return json(toOrderJson(updated), 200, { 'Cache-Control': 'no-store', ...cors });
}

// ------------------------------------------
// Pedidos de Mercado Pago abandonados
// ------------------------------------------
// Si el cliente nunca termina de pagar, el pedido queda "pendiente" con el
// stock tomado. Como el "retener stock" de WooCommerce: pasadas unas horas se
// cancela y el stock vuelve. Si despues entra el pago, el webhook lo reactiva.

const ABANDONED_AFTER_MS = 3 * 60 * 60 * 1000;

export async function releaseAbandonedOrders(env) {
    const limit = new Date(Date.now() - ABANDONED_AFTER_MS).toISOString();
    const { results } = await env.DB.prepare(
        `SELECT * FROM orders WHERE status = 'pending' AND date_created < ? ORDER BY id LIMIT 50`
    ).bind(limit).all();
    for (const row of results) {
        await setOrderStatus(env, null, row, 'cancelled');
        console.log(`Pedido ${row.id} cancelado: no se pago en ${ABANDONED_AFTER_MS / 3600000} horas`);
    }
}
