// ==========================================
// MERCADO PAGO (Checkout Pro)
// ==========================================
// El Access Token de produccion de la cuenta de la tienda lo carga la dueña en
// el panel (Métodos de cobro). Se guarda encriptado en D1 (ver settings.js) y
// al guardarlo se comprueba contra la API de Mercado Pago.
//
// 1. En el checkout se crea una "preferencia" con el pedido y el cliente va a
//    pagar a init_point. Al terminar vuelve a SITE_URL/pago (pago.js).
// 2. Mercado Pago avisa cada cambio del pago a /mp/webhook. El aviso solo trae
//    el id: el estado real se le pregunta a la API con el token, asi que un
//    aviso falso no puede marcar nada como pagado.

import { HttpError, json, nowIso, round2 } from './http.js';
import { getOrderRow, setOrderStatus, toOrderJson } from './orders.js';
import { notifyPaid } from './notify.js';
import { adminGetPaymentMethods, decryptSecret, encryptSecret, loadPaymentConfig, readSettings, writeSetting } from './settings.js';

const REFERENCE_PREFIX = 'lupa-';

// MP_API_URL solo existe para probar en local contra un simulador.
function api(env) {
    return (env.MP_API_URL || 'https://api.mercadopago.com').replace(/\/+$/, '');
}

function siteUrl(env) {
    return (env.SITE_URL || 'https://lupaecoart.site').replace(/\/+$/, '');
}

// order: fila de D1 recien creada; items: line items con price y quantity.
export async function createPreference(env, accessToken, order, items, billing, workerOrigin) {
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
            'Authorization': `Bearer ${accessToken}`,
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

async function fetchPayment(env, accessToken, paymentId) {
    const resp = await fetch(`${api(env)}/v1/payments/${encodeURIComponent(paymentId)}`, {
        headers: { 'Authorization': `Bearer ${accessToken}` },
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
    const paymentId = await paymentIdFrom(request, url);
    if (!paymentId) return json({ ok: true, ignored: 'no es un pago' });

    const { mpToken } = await loadPaymentConfig(env);
    if (!mpToken) return json({ ok: true, ignored: 'sin token' });

    const payment = await fetchPayment(env, mpToken, paymentId);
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

// ------------------------------------------
// Panel: PUT /admin/payment-methods/mercadopago { enabled, access_token? }
// ------------------------------------------
// Sin access_token solo cambia "enabled" (pausar o reactivar con el token que
// ya estaba). Con access_token lo comprueba contra la API antes de guardarlo.

async function fetchAccount(env, accessToken) {
    let resp;
    try {
        resp = await fetch(`${api(env)}/users/me`, { headers: { 'Authorization': `Bearer ${accessToken}` } });
    } catch {
        throw new HttpError('No se pudo comprobar el token con Mercado Pago. Probá de nuevo en unos minutos.', 502, 'lupa_mp_unreachable');
    }
    if ([400, 401, 403].includes(resp.status)) {
        throw new HttpError('Mercado Pago no aceptó ese Access Token. Revisá que sea el Access Token de producción (no la Public Key) y que esté completo.', 400, 'lupa_mp_token_invalid');
    }
    if (!resp.ok) {
        throw new HttpError(`Mercado Pago respondió con un error (${resp.status}). Probá de nuevo en unos minutos.`, 502, 'lupa_mp_unreachable');
    }
    const me = await resp.json();
    return {
        id: me.id || null,
        nickname: String(me.nickname || ''),
        email: String(me.email || ''),
        site_id: String(me.site_id || ''),
        test: accessToken.startsWith('TEST-') || (Array.isArray(me.tags) && me.tags.includes('test_user')),
    };
}

export async function adminSaveMercadoPago(env, body, cors) {
    const enabled = body.enabled !== false;
    const typed = typeof body.access_token === 'string' ? body.access_token.replace(/\s+/g, '') : '';
    const current = (await readSettings(env)).mercadopago || null;
    let next;

    if (typed) {
        if (!/^(APP_USR|TEST)-[A-Za-z0-9_-]{20,400}$/.test(typed)) {
            throw new HttpError('Eso no parece un Access Token de Mercado Pago: empieza con APP_USR- y es largo. Copialo entero.', 400, 'lupa_mp_token_format');
        }
        const account = await fetchAccount(env, typed);
        if (account.site_id && account.site_id !== 'MLU') {
            throw new HttpError(`Esa cuenta de Mercado Pago es de otro país (${account.site_id}). Tiene que ser una cuenta de Uruguay.`, 400, 'lupa_mp_wrong_site');
        }
        next = { enabled, token: await encryptSecret(env, typed), token_hint: typed.slice(-4), account, date_modified: nowIso() };
    } else {
        if (!current || !current.token) throw new HttpError('Pegá el Access Token de Mercado Pago.', 400, 'lupa_mp_token_missing');
        try {
            await decryptSecret(env, current.token);
        } catch {
            throw new HttpError('No se puede leer el Access Token guardado: volvé a pegarlo.', 400, 'lupa_mp_token_unreadable');
        }
        next = { ...current, enabled, date_modified: nowIso() };
    }

    await writeSetting(env, 'mercadopago', next);
    return adminGetPaymentMethods(env, cors);
}
