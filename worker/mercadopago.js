// ==========================================
// MERCADO PAGO (Checkout Pro)
// ==========================================
// Secret: MP_ACCESS_TOKEN (Access Token de produccion de la cuenta de la tienda,
// en mercadopago.com.uy/developers → Tus integraciones → Credenciales).
//
// 1. En el checkout se crea una "preferencia" con el pedido y el cliente va a
//    pagar a init_point. Al terminar vuelve a SITE_URL/pago (pago.js).
// 2. Mercado Pago avisa cada cambio del pago a /mp/webhook. El aviso solo trae
//    el id: el estado real se le pregunta a la API con el token, asi que un
//    aviso falso no puede marcar nada como pagado.

import { json, round2 } from './http.js';
import { getOrderRow, setOrderStatus, toOrderJson } from './orders.js';
import { notifyPaid } from './notify.js';

const REFERENCE_PREFIX = 'lupa-';

// MP_API_URL solo existe para probar en local contra un simulador.
function api(env) {
    return (env.MP_API_URL || 'https://api.mercadopago.com').replace(/\/+$/, '');
}

function token(env) {
    return (env.MP_ACCESS_TOKEN || '').trim();
}

export function mercadoPagoEnabled(env) {
    return Boolean(token(env));
}

function siteUrl(env) {
    return (env.SITE_URL || 'https://lupaecoart.site').replace(/\/+$/, '');
}

// order: fila de D1 recien creada; items: line items con price y quantity.
export async function createPreference(env, order, items, billing, workerOrigin) {
    const discount = Number(order.discount_total) || 0;
    // Mercado Pago no acepta lineas negativas: con cupon va una sola linea con el total.
    const mpItems = discount > 0
        ? [{ id: String(order.id), title: `Pedido #${order.id} · Lupa Ecoart`, quantity: 1, unit_price: round2(order.total), currency_id: 'UYU' }]
        : items.map(item => ({
            id: String(item.product_id),
            title: String(item.name).slice(0, 250),
            quantity: item.quantity,
            unit_price: round2(item.price),
            currency_id: 'UYU',
        }));

    const back = `${siteUrl(env)}/pago`;
    const body = {
        items: mpItems,
        payer: { name: billing.first_name, surname: billing.last_name, email: billing.email },
        external_reference: `${REFERENCE_PREFIX}${order.id}`,
        back_urls: { success: back, pending: back, failure: back },
        auto_return: 'approved',
        notification_url: `${workerOrigin}/mp/webhook`,
        statement_descriptor: 'LUPA ECOART',
        metadata: { order_id: order.id },
    };

    const resp = await fetch(`${api(env)}/checkout/preferences`, {
        method: 'POST',
        headers: {
            'Authorization': `Bearer ${token(env)}`,
            'Content-Type': 'application/json',
            'X-Idempotency-Key': `${REFERENCE_PREFIX}${order.id}`,
        },
        body: JSON.stringify(body),
    });
    if (!resp.ok) {
        throw new Error(`Mercado Pago respondio ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
    }
    const data = await resp.json();
    if (!data.init_point) throw new Error('Mercado Pago no devolvio el link de pago');
    return { id: data.id, url: data.init_point };
}

async function fetchPayment(env, paymentId) {
    const resp = await fetch(`${api(env)}/v1/payments/${encodeURIComponent(paymentId)}`, {
        headers: { 'Authorization': `Bearer ${token(env)}` },
    });
    if (resp.status === 404) return null;
    if (!resp.ok) throw new Error(`Mercado Pago respondio ${resp.status} al consultar el pago ${paymentId}`);
    return resp.json();
}

// El aviso puede venir como webhook (JSON con type/data.id) o como IPN viejo
// (?topic=payment&id=…). Solo interesan los pagos.
async function paymentIdFrom(request, url) {
    let body = {};
    if (request.method === 'POST') {
        try { body = await request.json(); } catch { /* sin cuerpo */ }
    }
    const type = body.type || body.topic || url.searchParams.get('type') || url.searchParams.get('topic') || '';
    if (type !== 'payment') return null;
    const id = (body.data && body.data.id) || url.searchParams.get('data.id') || url.searchParams.get('id') || '';
    return /^\d+$/.test(String(id)) ? String(id) : null;
}

export async function handleMercadoPagoWebhook(request, env, url, ctx) {
    if (url.pathname !== '/mp/webhook') return json({ error: 'No existe' }, 404);
    if (!mercadoPagoEnabled(env)) return json({ ok: true, ignored: 'sin token' });

    const paymentId = await paymentIdFrom(request, url);
    if (!paymentId) return json({ ok: true, ignored: 'no es un pago' });

    const payment = await fetchPayment(env, paymentId);
    if (!payment) return json({ ok: true, ignored: 'pago inexistente' });

    const match = String(payment.external_reference || '').match(/^lupa-(\d+)$/);
    if (!match) return json({ ok: true, ignored: 'pago de otra integracion' });

    const row = await getOrderRow(env, Number(match[1]));
    if (!row || row.payment_method !== 'woo-mercado-pago-basic') return json({ ok: true, ignored: 'pedido inexistente' });

    const paid = ['processing', 'completed'].includes(row.status);
    const status = payment.status;
    let next = null;
    const extra = {};

    if (status === 'approved') {
        const amountOk = payment.currency_id === 'UYU' && Number(payment.transaction_amount) + 0.01 >= Number(row.total);
        if (!amountOk) {
            console.error(`Pago ${paymentId} del pedido ${row.id}: monto ${payment.transaction_amount} ${payment.currency_id}, esperado ${row.total} UYU`);
            next = paid ? null : 'on-hold';
        } else if (!paid) {
            next = 'processing';
        }
        extra.mp_payment_id = paymentId;
    } else if (['pending', 'in_process', 'authorized'].includes(status)) {
        if (['pending', 'failed', 'cancelled'].includes(row.status)) next = 'on-hold';
    } else if (['rejected', 'cancelled'].includes(status)) {
        // Un intento rechazado no toca un pedido que ya se pago con otro intento.
        if (row.status === 'pending' || (row.status === 'on-hold' && !row.mp_payment_id)) next = 'failed';
    } else if (['refunded', 'charged_back'].includes(status)) {
        if (row.mp_payment_id === paymentId && row.status !== 'refunded') next = 'refunded';
    }

    if (next && next !== row.status) {
        const updated = await setOrderStatus(env, ctx, row, next, extra);
        if (next === 'processing') ctx.waitUntil(notifyPaid(env, toOrderJson(updated)));
    } else if (extra.mp_payment_id && extra.mp_payment_id !== row.mp_payment_id) {
        await env.DB.prepare('UPDATE orders SET mp_payment_id = ? WHERE id = ?').bind(extra.mp_payment_id, row.id).run();
    }

    return json({ ok: true, order: row.id, status: next || row.status });
}
