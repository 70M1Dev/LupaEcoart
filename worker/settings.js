// ==========================================
// METODOS DE COBRO (panel → "Métodos de cobro")
// ==========================================
// La dueña carga desde el panel el Access Token de Mercado Pago y los datos de
// su cuenta bancaria. Se guardan en la tabla settings de D1, una fila por metodo:
//   mercadopago: { enabled, token (encriptado), token_hint, account, date_modified }
//                (lo guarda adminSaveMercadoPago, en mercadopago.js)
//   bacs:        { enabled, bank, holder, account_type, currency, number, branch, notes, date_modified }
//
// El token va encriptado con AES-GCM y la clave del secret SETTINGS_KEY (32
// bytes en base64): una copia de la base sola no alcanza para usarlo. El panel
// nunca lo recibe de vuelta, solo los ultimos 4 caracteres.

import { HttpError, cleanText, json, nowIso } from './http.js';

const KEYS = ['mercadopago', 'bacs'];

export const ACCOUNT_TYPES = { caja_ahorro: 'Caja de ahorro', cuenta_corriente: 'Cuenta corriente' };
export const CURRENCIES = { UYU: 'pesos', USD: 'dólares' };

// ------------------------------------------
// Lectura y escritura
// ------------------------------------------

export async function readSettings(env) {
    const { results } = await env.DB.prepare(`SELECT key, value FROM settings WHERE key IN (${KEYS.map(() => '?').join(',')})`)
        .bind(...KEYS).all();
    const out = {};
    for (const row of results) {
        try { out[row.key] = JSON.parse(row.value); } catch { /* fila corrupta: como si no estuviera */ }
    }
    return out;
}

export async function writeSetting(env, key, value) {
    await env.DB.prepare(`INSERT INTO settings (key, value, date_modified) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, date_modified = excluded.date_modified`)
        .bind(key, JSON.stringify(value), nowIso()).run();
}

// ------------------------------------------
// Encriptado del token
// ------------------------------------------

const toB64 = bytes => btoa(String.fromCharCode(...bytes));
const fromB64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));

async function settingsKey(env) {
    let raw;
    try { raw = fromB64(String(env.SETTINGS_KEY || '').trim()); } catch { raw = new Uint8Array(); }
    if (raw.length !== 32) {
        throw new HttpError('El servidor de la tienda no tiene configurada la clave SETTINGS_KEY. Avisale a quien mantiene la tienda.', 500, 'lupa_settings_key_missing');
    }
    return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encryptSecret(env, text) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await settingsKey(env), new TextEncoder().encode(text));
    return `v1:${toB64(iv)}:${toB64(new Uint8Array(data))}`;
}

export async function decryptSecret(env, stored) {
    const [version, iv, data] = String(stored || '').split(':');
    if (version !== 'v1' || !iv || !data) throw new Error('formato desconocido');
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(iv) }, await settingsKey(env), fromB64(data));
    return new TextDecoder().decode(plain);
}

// ------------------------------------------
// Lo que usan la tienda y el webhook
// ------------------------------------------

export function bacsText(b) {
    return [
        `Banco: ${b.bank}`,
        `Titular: ${b.holder}`,
        `${ACCOUNT_TYPES[b.account_type] || 'Cuenta'} en ${CURRENCIES[b.currency] || 'pesos'}: ${b.number}`,
        b.branch ? `Sucursal: ${b.branch}` : '',
        b.notes || '',
    ].filter(Boolean).join('\n');
}

// mpToken se devuelve aunque Mercado Pago este pausado: los pedidos que ya
// estaban esperando el pago se tienen que poder confirmar igual (webhook).
export async function loadPaymentConfig(env) {
    const settings = await readSettings(env);
    const mp = settings.mercadopago || null;
    const bacs = settings.bacs || null;
    let mpToken = '';
    if (mp && mp.token) {
        try {
            mpToken = await decryptSecret(env, mp.token);
        } catch (err) {
            console.error(`No se pudo leer el token de Mercado Pago guardado: ${err.message}`);
        }
    }
    return {
        settings,
        mpToken,
        mpEnabled: Boolean(mp && mp.enabled && mpToken),
        bacsEnabled: Boolean(bacs && bacs.enabled),
        bacsText: bacs ? bacsText(bacs) : '',
    };
}

// ------------------------------------------
// Panel
// ------------------------------------------

export async function adminGetPaymentMethods(env, cors) {
    const config = await loadPaymentConfig(env);
    const mp = config.settings.mercadopago;
    const bacs = config.settings.bacs;
    return json({
        mercadopago: mp ? {
            configured: true,
            enabled: Boolean(mp.enabled),
            token_hint: mp.token_hint || '',
            token_error: !config.mpToken,
            account: mp.account || null,
            date_modified: mp.date_modified || null,
        } : { configured: false, enabled: false },
        bacs: bacs ? {
            configured: true,
            enabled: Boolean(bacs.enabled),
            bank: bacs.bank,
            holder: bacs.holder,
            account_type: bacs.account_type,
            currency: bacs.currency,
            number: bacs.number,
            branch: bacs.branch || '',
            notes: bacs.notes || '',
            text: bacsText(bacs),
            date_modified: bacs.date_modified || null,
        } : { configured: false, enabled: false },
    }, 200, { 'Cache-Control': 'no-store', ...cors });
}

const oneLine = (value, max) => cleanText(value, max).replace(/\s+/g, ' ');

function listEs(items) {
    return items.length > 1 ? `${items.slice(0, -1).join(', ')} y ${items.at(-1)}` : items[0];
}

export async function adminSaveBacs(env, body, cors) {
    const data = {
        enabled: body.enabled !== false,
        bank: oneLine(body.bank, 60),
        holder: oneLine(body.holder, 80),
        account_type: String(body.account_type || ''),
        currency: String(body.currency || ''),
        number: oneLine(body.number, 40),
        branch: oneLine(body.branch, 40),
        notes: cleanText(body.notes, 500),
        date_modified: nowIso(),
    };
    const missing = [];
    if (!data.bank) missing.push('el banco');
    if (!data.holder) missing.push('el titular');
    if (!ACCOUNT_TYPES[data.account_type]) missing.push('el tipo de cuenta');
    if (!CURRENCIES[data.currency]) missing.push('la moneda');
    if (!data.number) missing.push('el número de cuenta');
    if (missing.length) {
        throw new HttpError(`${missing.length > 1 ? 'Faltan' : 'Falta'} ${listEs(missing)}.`, 400, 'lupa_bacs_missing');
    }
    if (!/^[0-9A-Za-z .\/-]+$/.test(data.number) || !/\d/.test(data.number)) {
        throw new HttpError('El número de cuenta solo puede tener números, letras, espacios, guiones, barras y puntos.', 400, 'lupa_bacs_number');
    }
    await writeSetting(env, 'bacs', data);
    return adminGetPaymentMethods(env, cors);
}

// DELETE /admin/payment-methods/:key
export async function adminDeletePaymentMethod(env, key, cors) {
    await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(key).run();
    return adminGetPaymentMethods(env, cors);
}
