// ==========================================
// CARRITO Y CHECKOUT (/store/…)
// ==========================================
// Reemplaza a la Store API de WooCommerce con las mismas rutas y la misma forma
// de respuesta que usa checkout.js. El carrito no se guarda en ningun lado:
// viaja en el header Cart-Token (ids, cantidades y cupon en base64) y en cada
// pedido se recalculan precios, stock y cupon desde la base. Cambiar el token
// a mano no sirve de nada: el navegador nunca decide un precio.

import { HttpError, cleanText, json, nowIso, readJsonBody, round2 } from './http.js';
import { getProductRow, imageUrl, pricing, stockLimitOf } from './catalog.js';
import { PAYMENT_TITLES, getOrderRow, orderSearchText, reserveStock, setOrderStatus, toOrderJson } from './orders.js';
import { readPersonalizations, savePersonalizations } from './personalizations.js';
import { createPreference } from './mercadopago.js';
import { loadPaymentConfig } from './settings.js';
import { notifyNewOrder } from './notify.js';

const MAX_STORE_BODY_BYTES = 64 * 1024;
const MAX_CART_LINES = 50;
const MINOR_UNIT = 2; // los montos del carrito van en centesimos, como la Store API

// ------------------------------------------
// Token del carrito
// ------------------------------------------

function encodeToken(state) {
    const text = JSON.stringify({ i: state.items.map(it => [it.id, it.quantity]), c: state.coupon || null });
    const bytes = new TextEncoder().encode(text);
    let binary = '';
    bytes.forEach(b => { binary += String.fromCharCode(b); });
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function decodeToken(raw) {
    const empty = { items: [], coupon: null };
    if (!raw || raw.length > 4096) return empty;
    try {
        const binary = atob(raw.replace(/-/g, '+').replace(/_/g, '/'));
        const data = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, c => c.charCodeAt(0))));
        const items = (Array.isArray(data.i) ? data.i : [])
            .map(pair => ({ id: parseInt(pair[0], 10), quantity: parseInt(pair[1], 10) }))
            .filter(it => it.id > 0 && it.quantity > 0 && it.quantity <= 999)
            .slice(0, MAX_CART_LINES);
        const coupon = typeof data.c === 'string' ? data.c.slice(0, 50).toUpperCase() : null;
        return { items, coupon };
    } catch {
        return empty;
    }
}

// ------------------------------------------
// Pagos habilitados
// ------------------------------------------

// Mercado Pago y transferencia se ofrecen solo si la dueña los configuro y los
// tiene activos en el panel (Métodos de cobro). config: loadPaymentConfig().
export function enabledPayments(env, config) {
    const wanted = (env.PAYMENT_METHODS || 'woo-mercado-pago-basic,bacs,cod').split(',').map(s => s.trim());
    return wanted.filter(id => {
        if (id === 'woo-mercado-pago-basic') return config.mpEnabled;
        if (id === 'bacs') return config.bacsEnabled;
        return id === 'cod';
    });
}

// ------------------------------------------
// Armado del carrito
// ------------------------------------------

function minor(amount) {
    return String(Math.round((Number(amount) || 0) * 10 ** MINOR_UNIT));
}

async function loadRows(env, ids) {
    if (!ids.length) return new Map();
    const { results } = await env.DB.prepare(`SELECT * FROM products WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all();
    return new Map(results.map(r => [r.id, r]));
}

function outOfStock(name) {
    return new HttpError(`No hay stock suficiente de "${name}".`, 400, 'woocommerce_rest_product_out_of_stock');
}

function assertPurchasable(row, quantity) {
    if (!row || row.status === 'trash') {
        throw new HttpError('Este producto ya no existe.', 400, 'woocommerce_rest_cart_invalid_product');
    }
    if (row.status !== 'publish' || !(pricing(row).price > 0)) {
        throw new HttpError(`"${row.name}" ya no está a la venta.`, 400, 'woocommerce_rest_cart_product_is_not_purchasable');
    }
    if (quantity > stockLimitOf(row)) throw outOfStock(row.name);
}

async function findCoupon(env, code) {
    if (!code) return null;
    return env.DB.prepare('SELECT * FROM coupons WHERE code = ?').bind(code.trim().toUpperCase()).first();
}

function couponError(message) {
    return new HttpError(message, 400, 'woocommerce_rest_cart_coupon_error');
}

function couponDiscount(coupon, subtotal) {
    if (!coupon.active) throw couponError('Ese cupón no existe o no se puede usar en esta compra.');
    if (coupon.date_expires && new Date(coupon.date_expires).getTime() < Date.now()) throw couponError('Ese cupón ya venció.');
    if (coupon.usage_limit !== null && coupon.usage_count >= coupon.usage_limit) throw couponError('Ese cupón ya se usó todas las veces permitidas.');
    if (subtotal < (coupon.minimum_amount || 0)) {
        throw couponError(`Ese cupón es para compras desde $ ${coupon.minimum_amount}.`);
    }
    const amount = coupon.discount_type === 'percent'
        ? subtotal * Math.min(100, Math.max(0, coupon.amount)) / 100
        : Math.max(0, coupon.amount);
    return round2(Math.min(subtotal, amount));
}

// Calcula todo desde la base. strict = true lanza si algo no se puede comprar
// (checkout); si no, descarta en silencio lo que ya no existe.
async function priceCart(env, state, { strict = false } = {}) {
    const rows = await loadRows(env, state.items.map(it => it.id));
    const lines = [];
    for (const it of state.items) {
        const row = rows.get(it.id);
        if (strict) assertPurchasable(row, it.quantity);
        else if (!row || row.status !== 'publish') continue;
        const price = pricing(row).price;
        const subtotal = round2(price * it.quantity);
        lines.push({ row, product_id: row.id, name: row.name, quantity: it.quantity, price, subtotal, total: subtotal, manage_stock: Boolean(row.manage_stock) });
    }

    const subtotal = round2(lines.reduce((sum, l) => sum + l.subtotal, 0));
    let discount = 0;
    let coupon = null;
    if (state.coupon) {
        const found = await findCoupon(env, state.coupon);
        try {
            if (!found) throw couponError('Ese cupón no existe o no se puede usar en esta compra.');
            discount = couponDiscount(found, subtotal);
            coupon = found;
        } catch (err) {
            if (strict) throw err;
            state.coupon = null; // el cupon dejo de valer: se saca del carrito
        }
    }

    // El descuento se reparte en las lineas (para el detalle del pedido).
    if (discount > 0 && subtotal > 0) {
        let left = discount;
        lines.forEach((l, i) => {
            const share = i === lines.length - 1 ? left : round2(discount * l.subtotal / subtotal);
            l.total = round2(l.subtotal - share);
            left = round2(left - share);
        });
    }

    return { lines, subtotal, discount, total: round2(subtotal - discount), coupon };
}

function cartJson(env, origin, state, priced, config) {
    return {
        items: priced.lines.map(l => {
            const images = JSON.parse(l.row.images || '[]');
            return {
                key: String(l.product_id),
                id: l.product_id,
                name: l.name,
                quantity: l.quantity,
                images: images.slice(0, 1).map(img => ({ id: img.id, src: imageUrl(origin, img.key), thumbnail: imageUrl(origin, img.key), alt: '' })),
                prices: { price: minor(l.price), regular_price: minor(pricing(l.row).regular), currency_code: 'UYU', currency_minor_unit: MINOR_UNIT },
                totals: { line_subtotal: minor(l.subtotal), line_total: minor(l.total), currency_code: 'UYU', currency_minor_unit: MINOR_UNIT },
            };
        }),
        items_count: priced.lines.reduce((sum, l) => sum + l.quantity, 0),
        coupons: priced.coupon ? [{
            code: priced.coupon.code.toLowerCase(),
            discount_type: priced.coupon.discount_type,
            totals: { total_discount: minor(priced.discount), currency_code: 'UYU', currency_minor_unit: MINOR_UNIT },
        }] : [],
        totals: {
            currency_code: 'UYU',
            currency_minor_unit: MINOR_UNIT,
            total_items: minor(priced.subtotal),
            total_discount: minor(priced.discount),
            total_shipping: '0',
            total_price: minor(priced.total),
        },
        // El envio siempre se coordina con el cliente: no hay tarifas que elegir.
        needs_shipping: false,
        shipping_rates: [],
        payment_methods: enabledPayments(env, config),
        errors: [],
    };
}

async function cartResponse(env, origin, state, cors) {
    const [priced, config] = await Promise.all([priceCart(env, state), loadPaymentConfig(env)]);
    state.items = priced.lines.map(l => ({ id: l.product_id, quantity: l.quantity }));
    return json(cartJson(env, origin, state, priced, config), 200, {
        'Cart-Token': encodeToken(state),
        'Cache-Control': 'no-store',
        ...cors,
    });
}

// ------------------------------------------
// Acciones del carrito
// ------------------------------------------

async function addItem(env, state, body) {
    const id = parseInt(body.id, 10);
    const quantity = parseInt(body.quantity ?? 1, 10);
    if (!(id > 0) || !(quantity > 0) || quantity > 999) throw new HttpError('Producto o cantidad no validos.', 400, 'rest_invalid_param');

    const line = state.items.find(it => it.id === id);
    const wanted = (line ? line.quantity : 0) + quantity;
    assertPurchasable(await getProductRow(env, id), wanted);

    if (line) line.quantity = wanted;
    else {
        if (state.items.length >= MAX_CART_LINES) throw new HttpError('El carrito tiene demasiados productos.', 400, 'rest_invalid_param');
        state.items.push({ id, quantity });
    }
}

async function updateItem(env, state, body) {
    const id = parseInt(body.key ?? body.id, 10);
    const quantity = parseInt(body.quantity, 10);
    const line = state.items.find(it => it.id === id);
    if (!line) throw new HttpError('Ese producto no está en el carrito.', 404, 'woocommerce_rest_cart_invalid_key');
    if (!(quantity > 0) || quantity > 999) throw new HttpError('Cantidad no valida.', 400, 'rest_invalid_param');
    assertPurchasable(await getProductRow(env, id), quantity);
    line.quantity = quantity;
}

function removeItem(state, body) {
    const id = parseInt(body.key ?? body.id, 10);
    if (!state.items.some(it => it.id === id)) throw new HttpError('Ese producto no está en el carrito.', 404, 'woocommerce_rest_cart_invalid_key');
    state.items = state.items.filter(it => it.id !== id);
}

async function applyCoupon(env, state, body) {
    const code = cleanText(body.code, 50).toUpperCase();
    if (!code) throw couponError('Escribí el código del cupón.');
    const coupon = await findCoupon(env, code);
    if (!coupon) throw couponError('Ese cupón no existe o no se puede usar en esta compra.');
    const priced = await priceCart(env, { ...state, coupon: null });
    couponDiscount(coupon, priced.subtotal); // lanza si no aplica
    state.coupon = coupon.code;
}

// ------------------------------------------
// Checkout: crea el pedido
// ------------------------------------------

const ADDRESS_FIELDS = { first_name: 100, last_name: 100, address_1: 200, address_2: 200, city: 100, state: 10, postcode: 20, country: 2, phone: 40 };
const REQUIRED = { first_name: 'nombre', last_name: 'apellido', address_1: 'dirección', city: 'ciudad', state: 'departamento', postcode: 'código postal', phone: 'teléfono' };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function cleanAddress(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const out = {};
    for (const [key, max] of Object.entries(ADDRESS_FIELDS)) out[key] = cleanText(source[key], max).replace(/\n/g, ' ');
    out.country = 'UY';
    return out;
}

function validateCheckout(body, env, config) {
    const billing = cleanAddress(body.billing_address);
    const email = cleanText(body.billing_address && body.billing_address.email, 120);
    const missing = Object.keys(REQUIRED).filter(k => !billing[k]).map(k => REQUIRED[k]);
    if (missing.length) {
        throw new HttpError(`Faltan datos: ${missing.join(', ')}.`, 400, 'rest_invalid_param', { params: { billing_address: `Completá ${missing.join(', ')}.` } });
    }
    if (!EMAIL_RE.test(email)) throw new HttpError('Revisá el email: parece que no es válido.', 400, 'rest_invalid_email');
    billing.email = email;

    const shipping = cleanAddress(body.shipping_address && body.shipping_address.address_1 ? body.shipping_address : body.billing_address);
    const method = String(body.payment_method || '');
    if (!enabledPayments(env, config).includes(method)) throw new HttpError('Elegí un método de pago.', 400, 'woocommerce_rest_invalid_payment_method');
    return { billing, shipping, method, note: cleanText(body.customer_note, 4000) };
}

// Estado inicial como en WooCommerce: Mercado Pago espera el pago,
// transferencia queda en espera y "a coordinar" pasa directo a preparar.
const INITIAL_STATUS = { 'woo-mercado-pago-basic': 'pending', bacs: 'on-hold', cod: 'processing' };

async function checkout(request, env, url, ctx, state, cors) {
    const body = await readJsonBody(request, MAX_STORE_BODY_BYTES);
    if (!state.items.length) throw new HttpError('Tu carrito está vacío.', 400, 'woocommerce_rest_cart_empty');

    const config = await loadPaymentConfig(env);
    const { billing, shipping, method, note } = validateCheckout(body, env, config);
    const personalizations = await readPersonalizations(env, body.lupa_personalizations);
    const priced = await priceCart(env, state, { strict: true });
    if (!priced.lines.length) throw new HttpError('Tu carrito está vacío.', 400, 'woocommerce_rest_cart_empty');

    const short = await reserveStock(env, priced.lines);
    if (short) throw outOfStock(short.name);

    const now = nowIso();
    const lineItems = priced.lines.map(l => ({
        product_id: l.product_id, name: l.name, quantity: l.quantity, price: l.price, subtotal: l.subtotal, total: l.total,
    }));

    let orderId;
    try {
        const result = await env.DB.prepare(
            `INSERT INTO orders (status, payment_method, payment_method_title, billing, shipping, customer_note, line_items,
                                 coupon_code, subtotal, discount_total, total, stock_reduced, search_text, date_created, date_modified)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, '', ?, ?)`
        ).bind(
            INITIAL_STATUS[method], method, PAYMENT_TITLES[method], JSON.stringify(billing), JSON.stringify(shipping), note,
            JSON.stringify(lineItems), priced.coupon ? priced.coupon.code : null, priced.subtotal, priced.discount, priced.total, now, now,
        ).run();
        orderId = result.meta.last_row_id;
    } catch (err) {
        // Sin pedido no tiene que quedar el stock tomado.
        await env.DB.batch(priced.lines.filter(l => l.manage_stock).map(l => env.DB.prepare(
            'UPDATE products SET stock_quantity = COALESCE(stock_quantity, 0) + ? WHERE id = ? AND manage_stock = 1'
        ).bind(l.quantity, l.product_id)));
        throw err;
    }

    const followUps = [env.DB.prepare('UPDATE orders SET search_text = ? WHERE id = ?').bind(orderSearchText(orderId, billing), orderId)];
    if (priced.coupon) followUps.push(env.DB.prepare('UPDATE coupons SET usage_count = usage_count + 1 WHERE code = ?').bind(priced.coupon.code));
    await env.DB.batch(followUps);

    if (personalizations.length) {
        // El pedido ya existe: un fallo aca no lo puede frenar, queda en el log
        // y el texto igual llega en la nota del pedido.
        try {
            await savePersonalizations(env, orderId, personalizations);
        } catch (err) {
            console.error(`No se guardaron las personalizaciones del pedido ${orderId}: ${err.message}`);
        }
    }

    let row = await getOrderRow(env, orderId);
    const paymentResult = { payment_status: 'success', payment_details: [], redirect_url: '' };

    if (method === 'woo-mercado-pago-basic') {
        try {
            const pref = await createPreference(env, config.mpToken, row, lineItems, billing, url.origin);
            await env.DB.prepare('UPDATE orders SET mp_preference_id = ?, payment_url = ? WHERE id = ?').bind(pref.id, pref.url, orderId).run();
            paymentResult.redirect_url = pref.url;
        } catch (err) {
            console.error(`Pedido ${orderId}: ${err.message}`);
            row = await setOrderStatus(env, ctx, row, 'failed');
            paymentResult.payment_status = 'failure';
            paymentResult.payment_details.push({ key: 'error', value: 'No se pudo iniciar el pago con Mercado Pago. Probá de nuevo o elegí otra forma de pago.' });
        }
    } else if (method === 'bacs') {
        paymentResult.payment_details.push({ key: 'instructions', value: config.bacsText });
    }

    if (paymentResult.payment_status === 'success') ctx.waitUntil(notifyNewOrder(env, toOrderJson(row)));

    return json({
        order_id: orderId,
        order_number: String(orderId),
        status: row.status,
        order_key: '',
        customer_note: note,
        billing_address: billing,
        shipping_address: shipping,
        payment_method: method,
        payment_result: paymentResult,
    }, 200, {
        // Pedido hecho: el carrito queda vacio.
        'Cart-Token': encodeToken({ items: [], coupon: null }),
        'Cache-Control': 'no-store',
        ...cors,
    });
}

// ------------------------------------------
// Router de /store
// ------------------------------------------

const ROUTES = {
    'GET /store/cart': null,
    'POST /store/cart/add-item': (env, state, body) => addItem(env, state, body),
    'POST /store/cart/update-item': (env, state, body) => updateItem(env, state, body),
    'POST /store/cart/remove-item': (env, state, body) => removeItem(state, body),
    'POST /store/cart/apply-coupon': (env, state, body) => applyCoupon(env, state, body),
    'POST /store/cart/remove-coupon': (env, state) => { state.coupon = null; },
    // El cliente y el envio no cambian nada: el envio se coordina y los datos llegan en el checkout.
    'POST /store/cart/update-customer': null,
    'POST /store/cart/select-shipping-rate': null,
};

export async function handleStore(request, env, url, ctx, cors) {
    const state = decodeToken(request.headers.get('Cart-Token'));

    if (url.pathname === '/store/checkout') {
        if (request.method !== 'POST') throw new HttpError(`Metodo no permitido: ${request.method}`, 405);
        return checkout(request, env, url, ctx, state, cors);
    }

    const key = `${request.method} ${url.pathname}`;
    if (!(key in ROUTES)) {
        const known = Object.keys(ROUTES).some(k => k.endsWith(` ${url.pathname}`));
        throw new HttpError(known ? `Metodo no permitido: ${request.method}` : `Endpoint no permitido: ${url.pathname}`, known ? 405 : 403);
    }

    const action = ROUTES[key];
    if (action) {
        const body = request.method === 'POST' ? await readJsonBody(request, MAX_STORE_BODY_BYTES) : {};
        await action(env, state, body);
    }
    return cartResponse(env, url.origin, state, cors);
}
