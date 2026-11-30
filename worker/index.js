/**
 * Cloudflare Worker — backend de la tienda Lupa Ecoart
 *
 * Reemplaza a WordPress + WooCommerce (Hostinger) con D1 y KV, en el plan
 * gratis de Cloudflare. Mantiene las rutas y el formato de respuesta que ya
 * usaban la tienda y el panel, asi que el frontend casi no cambio.
 *
 *   /products…            Catalogo publico (solo productos publicados).
 *   /img/<key>            Fotos de productos (KV, binding IMAGES).
 *   /store/…              Carrito y checkout (crea el pedido en D1).
 *   /custom/upload        Archivo de personalizacion que sube el cliente.
 *   /admin/…              Panel: productos, fotos y pedidos. Usuario y clave
 *                         propios (tabla users), en "Authorization: Basic".
 *   /mp/webhook           Avisos de pago de Mercado Pago.
 *
 * Una vez por hora (cron) se cancelan los pedidos de Mercado Pago que nunca
 * se pagaron, para devolver su stock.
 *
 * Ver DEPLOY.md para crear la base, cargar los secrets y publicar.
 */

import { HttpError, corsHeaders, errorFrom, matchRoute, originRejected, readJsonBody, zoneOf, json } from './http.js';
import {
    adminCategories, adminCreateProduct, adminDeleteProduct, adminGetProduct, adminListProducts, adminUpdateProduct,
    adminUploadImage, handleImage, handlePublicCatalog,
} from './catalog.js';
import { handleStore } from './store.js';
import { adminPersonalizations, handleCustomUpload } from './personalizations.js';
import { adminGetOrder, adminListOrders, adminUpdateOrder, getOrderRow, releaseAbandonedOrders } from './orders.js';
import { adminSaveMercadoPago, handleMercadoPagoWebhook } from './mercadopago.js';
import { adminDeletePaymentMethod, adminGetPaymentMethods, adminSaveBacs } from './settings.js';
import { authenticate, changePassword, userJson } from './auth.js';

const MAX_ADMIN_JSON_BYTES = 256 * 1024;

// withTemporaryPassword: rutas que se pueden usar antes de cambiar la clave temporal.
const ADMIN_ROUTES = [
    { re: /^\/admin\/me$/, methods: ['GET'], withTemporaryPassword: true, run: ({ user, cors }) => json(userJson(user), 200, { 'Cache-Control': 'no-store', ...cors }) },
    {
        re: /^\/admin\/me\/password$/, methods: ['POST'], withTemporaryPassword: true,
        run: async ({ request, env, user, cors }) =>
            json(userJson(await changePassword(env, user, await readJsonBody(request, 4096))), 200, { 'Cache-Control': 'no-store', ...cors }),
    },
    { re: /^\/admin\/products\/categories$/, methods: ['GET'], run: ({ env, cors }) => adminCategories(env, cors) },
    {
        re: /^\/admin\/products$/, methods: ['GET', 'POST'],
        run: async ({ request, env, url, cors }) => request.method === 'GET'
            ? adminListProducts(env, url, cors)
            : adminCreateProduct(env, url, await readJsonBody(request, MAX_ADMIN_JSON_BYTES), cors),
    },
    {
        re: /^\/admin\/products\/(\d+)$/, methods: ['GET', 'PUT', 'DELETE'],
        run: async ({ request, env, url, match, cors }) => {
            const id = Number(match[1]);
            if (request.method === 'GET') return adminGetProduct(env, url, id, cors);
            if (request.method === 'DELETE') return adminDeleteProduct(env, url, id, cors);
            return adminUpdateProduct(env, url, id, await readJsonBody(request, MAX_ADMIN_JSON_BYTES), cors);
        },
    },
    { re: /^\/admin\/media$/, methods: ['POST'], run: ({ request, env, url, cors }) => adminUploadImage(request, env, url, cors) },
    { re: /^\/admin\/orders$/, methods: ['GET'], run: ({ env, url, cors }) => adminListOrders(env, url, cors) },
    {
        re: /^\/admin\/orders\/(\d+)$/, methods: ['GET', 'PUT'],
        run: async ({ request, env, ctx, match, cors }) => request.method === 'GET'
            ? adminGetOrder(env, Number(match[1]), cors)
            : adminUpdateOrder(env, ctx, Number(match[1]), await readJsonBody(request, MAX_ADMIN_JSON_BYTES), cors),
    },
    { re: /^\/admin\/payment-methods$/, methods: ['GET'], run: ({ env, cors }) => adminGetPaymentMethods(env, cors) },
    {
        re: /^\/admin\/payment-methods\/(mercadopago|bacs)$/, methods: ['PUT', 'DELETE'],
        run: async ({ request, env, match, cors }) => {
            if (request.method === 'DELETE') return adminDeletePaymentMethod(env, match[1], cors);
            const body = await readJsonBody(request, 8192);
            return match[1] === 'mercadopago' ? adminSaveMercadoPago(env, body, cors) : adminSaveBacs(env, body, cors);
        },
    },
    {
        re: /^\/admin\/orders\/(\d+)\/(?:personalizations|files\/([0-9a-f-]{36}))$/, methods: ['GET'],
        run: async ({ env, match, cors }) => {
            if (!(await getOrderRow(env, Number(match[1])))) throw new HttpError('Pedido no encontrado.', 404, 'woocommerce_rest_shop_order_invalid_id');
            return adminPersonalizations(env, match[1], match[2], cors);
        },
    },
];

async function handleAdmin(request, env, url, ctx, cors) {
    if (originRejected(request, env)) throw new HttpError('Origen no permitido', 403);

    const found = matchRoute(ADMIN_ROUTES, url.pathname);
    if (!found) throw new HttpError(`Endpoint no permitido: ${url.pathname}`, 403);
    if (!found.route.methods.includes(request.method)) throw new HttpError(`Metodo no permitido: ${request.method}`, 405);

    const user = await authenticate(request, env);
    if (!user) throw new HttpError('Usuario o contraseña incorrectos.', 401, 'incorrect_password');
    if (user.must_change_password && !found.route.withTemporaryPassword) {
        throw new HttpError('Antes de seguir tenés que elegir una clave nueva.', 403, 'lupa_password_change_required');
    }

    return found.route.run({ request, env, url, ctx, cors, user, match: found.match });
}

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);
        const zone = zoneOf(url.pathname);
        const cors = corsHeaders(request, env, zone);

        // CORS preflight
        if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

        try {
            if (zone === 'img') return await handleImage(request, env, url);
            if (!env.DB) throw new HttpError('El Worker no tiene la base de datos configurada (DB)', 500);
            if (zone === 'mp') return await handleMercadoPagoWebhook(request, env, url, ctx);
            if (zone === 'admin') return await handleAdmin(request, env, url, ctx, cors);
            if (zone === 'store') {
                if (originRejected(request, env)) throw new HttpError('Origen no permitido', 403);
                return await handleStore(request, env, url, ctx, cors);
            }
            if (zone === 'custom') return await handleCustomUpload(request, env, url, cors);
            return await handlePublicCatalog(request, env, url, cors);
        } catch (err) {
            if (err instanceof HttpError) return errorFrom(err, cors);
            console.error(`${request.method} ${url.pathname}: ${err && err.stack || err}`);
            // El webhook de Mercado Pago reintenta si no recibe 2xx: ahi conviene que reintente.
            return json({ code: 'lupa_internal_error', message: 'Error interno de la tienda. Probá de nuevo en unos minutos.', error: 'Error interno' }, 500, { 'Cache-Control': 'no-store', ...cors });
        }
    },

    async scheduled(event, env, ctx) {
        ctx.waitUntil(releaseAbandonedOrders(env));
    },
};
