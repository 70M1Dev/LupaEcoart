// ==========================================
// AVISO DE PEDIDOS POR WHATSAPP (CallMeBot)
// ==========================================
// Secrets: CALLMEBOT_PHONE (ej: 59894319604) y CALLMEBOT_APIKEY.
// Sin esos secrets no se manda nada. Si falla, el pedido no se ve afectado.

const ORDER_STATUS_LABELS = {
    pending: 'pendiente de pago',
    'on-hold': 'en espera, confirmar pago',
    processing: 'pagado o a coordinar',
    completed: 'completado',
    cancelled: 'cancelado',
    failed: 'pago fallido',
};

function formatPesos(value) {
    const n = Number(value);
    return `$ ${(isFinite(n) ? n : 0).toLocaleString('es-UY', { maximumFractionDigits: 2 })}`;
}

// Telefono uruguayo del cliente → numero para wa.me (099123456 → 59899123456).
function whatsappDigits(phone) {
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits.startsWith('598') && digits.length >= 11) return digits;
    if (digits.startsWith('09') && digits.length === 9) return `598${digits.slice(1)}`;
    if (digits.startsWith('9') && digits.length === 8) return `598${digits}`;
    return '';
}

function panelUrl(env) {
    return `${(env.SITE_URL || 'https://lupaecoart.site').replace(/\/+$/, '')}/admin`;
}

function orderMessage(env, order) {
    const b = order.billing || {};
    const s = order.shipping || {};
    const status = ORDER_STATUS_LABELS[order.status] || order.status;
    const lines = [
        `🛒 *Nuevo pedido #${order.number || order.id}*`,
        `Total: *${formatPesos(order.total)}*`,
        `Pago: ${order.payment_method_title || order.payment_method} (${status})`,
        '',
        `Cliente: ${[b.first_name, b.last_name].filter(Boolean).join(' ')}`,
    ];
    if (b.phone) {
        const wa = whatsappDigits(b.phone);
        lines.push(`Tel: ${b.phone}${wa ? ` · wa.me/${wa}` : ''}`);
    }
    if (b.email) lines.push(`Email: ${b.email}`);
    const place = [s.address_1 || b.address_1, s.city || b.city].filter(Boolean).join(', ');
    if (place) lines.push(`Envío: ${place}`);

    lines.push('', '*Productos*');
    (order.line_items || []).forEach(item => lines.push(`- ${item.quantity} × ${item.name}`));
    (order.shipping_lines || []).forEach(line => lines.push(`- ${line.method_title}: ${Number(line.total) === 0 ? 'a coordinar' : formatPesos(line.total)}`));
    (order.coupon_lines || []).forEach(line => lines.push(`- Cupón ${String(line.code).toUpperCase()}: -${formatPesos(line.discount)}`));

    if (order.customer_note) lines.push('', `Nota: ${order.customer_note}`);
    lines.push('', `Ver en el panel: ${panelUrl(env)}`);
    return lines.join('\n');
}

async function sendWhatsapp(env, text) {
    const phone = (env.CALLMEBOT_PHONE || '').replace(/\D/g, '');
    const apikey = (env.CALLMEBOT_APIKEY || '').trim();
    if (!phone || !apikey) return;

    const url = new URL('https://api.callmebot.com/whatsapp.php');
    url.searchParams.set('phone', phone);
    url.searchParams.set('text', text);
    url.searchParams.set('apikey', apikey);
    try {
        const resp = await fetch(url.toString());
        if (!resp.ok) console.error(`CallMeBot respondio ${resp.status}: ${await resp.text()}`);
    } catch (err) {
        console.error(`CallMeBot no respondio: ${err.message}`);
    }
}

export function notifyNewOrder(env, order) {
    return sendWhatsapp(env, orderMessage(env, order));
}

export function notifyPaid(env, order) {
    return sendWhatsapp(env, `✅ *Pedido #${order.number} pagado* con Mercado Pago: ${formatPesos(order.total)}.\nVer en el panel: ${panelUrl(env)}`);
}
