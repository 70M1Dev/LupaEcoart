# Deploy — Lupa Ecoart

```
Navegador ──► GitHub Pages (lupaecoart.site, build de Astro)
         └──► Cloudflare Worker lupaecoart-wc-proxy
                 ├─ D1 "lupaecoart"   productos, pedidos, cupones, usuarios del panel
                 ├─ KV IMAGES         fotos de productos
                 ├─ KV CUSTOM_FILES   archivos de personalización de los pedidos
                 ├─ Mercado Pago      cobros (Checkout Pro) + webhook /mp/webhook
                 └─ CallMeBot         aviso de pedidos nuevos por WhatsApp
```

Todo entra en el plan gratis de Cloudflare (Workers, D1 y KV no piden tarjeta).
Hasta noviembre de 2026 el backend era WordPress + WooCommerce en Hostinger; el
plan venció y se reemplazó por este Worker, que mantiene las mismas rutas.

Todos los comandos se corren en la carpeta del proyecto. `wrangler` ya viene
con `npx`; la primera vez hay que iniciar sesión **con la cuenta de Cloudflare
de la tienda** (la del subdominio `upa-coart.workers.dev`):

```bash
npx wrangler login
```

## Paso 1 — Base de datos y fotos (una sola vez)

```bash
npx wrangler d1 create lupaecoart              # copiar el database_id a wrangler.toml
npx wrangler kv namespace create IMAGES        # copiar el id a wrangler.toml
npx wrangler d1 migrations apply lupaecoart --remote
```

La migración crea las tablas y las 5 categorías (`papeleria`, `corte-laser`,
`personalizados`, `reciclables`, `otros`). Los pedidos empiezan en el #1001.

## Paso 2 — Secrets

Se cargan encriptados en Cloudflare: no van en el repo ni en el chat.

```bash
npx wrangler secret put ALLOWED_ORIGINS     # https://lupaecoart.site,https://70m1dev.github.io
npx wrangler secret put MP_ACCESS_TOKEN     # ver Paso 5
npx wrangler secret put BACS_INSTRUCTIONS   # datos de la cuenta para transferir (ver abajo)
npx wrangler secret put CALLMEBOT_PHONE     # ver Paso 6
npx wrangler secret put CALLMEBOT_APIKEY
```

`BACS_INSTRUCTIONS` es el texto que ve el cliente al elegir transferencia, por
ejemplo banco, tipo y número de cuenta, titular y "mandá el comprobante por
WhatsApp". Para cortar líneas, escribirlo en un archivo y cargarlo con
`npx wrangler secret put BACS_INSTRUCTIONS < datos-cuenta.txt` (y borrar el archivo).

Cada método de pago aparece en el checkout solo si está configurado:
Mercado Pago con `MP_ACCESS_TOKEN` y transferencia con `BACS_INSTRUCTIONS`.
"Coordinar por WhatsApp" está siempre. El orden y cuáles se ofrecen se cambian
en `PAYMENT_METHODS` (`wrangler.toml`).

Los secrets viejos de WooCommerce (`WC_BASE_URL`, `WC_CONSUMER_KEY`,
`WC_CONSUMER_SECRET`) ya no se usan y se pueden borrar con `npx wrangler secret delete`.

## Paso 3 — Publicar el Worker

```bash
npx wrangler deploy
curl https://lupaecoart-wc-proxy.upa-coart.workers.dev/products/categories
```

Tiene que devolver las 5 categorías en JSON.

## Paso 4 — Usuario del panel

```bash
npx wrangler d1 migrations apply lupaecoart --remote   # si hay migraciones nuevas
node scripts/crear-usuario.mjs <usuario> "<Nombre visible>" --email <correo>
```

Genera una **clave temporal** (tipo `k7mq-3xpa-hr2d`), guarda en D1 solo su hash
y la deja en `.secretos/panel-<usuario>.txt` (fuera de git) para pasársela a la
dueña por un canal privado. Se entra con el usuario o con el correo, y en el
primer ingreso el panel obliga a elegir una clave propia (mínimo 10
caracteres); hasta entonces el Worker no deja usar nada más.

Si se olvida la clave, correrlo de nuevo con el mismo usuario la resetea: la
vieja deja de andar en todos los dispositivos y vuelve a pedir el cambio.

Entrar a `https://lupaecoart.site/admin` y probar.

## Paso 5 — Mercado Pago (Checkout Pro)

1. Con la cuenta de Mercado Pago de la tienda, entrar a
   **mercadopago.com.uy/developers → Tus integraciones → Crear aplicación**
   (tipo "Pagos online", producto **Checkout Pro**).
2. En la aplicación → **Credenciales de producción** → copiar el **Access Token**
   (`APP_USR-…`) y cargarlo con `npx wrangler secret put MP_ACCESS_TOKEN`.
3. `npx wrangler deploy` no hace falta: los secrets se aplican solos.

No hay que configurar webhooks en el panel de Mercado Pago: cada pedido le dice
a dónde avisar (`notification_url` = `…workers.dev/mp/webhook`) y a dónde volver
(`back_urls` = `https://lupaecoart.site/pago`).

Estados del pedido:

| Mercado Pago | Pedido |
| --- | --- |
| Se creó el link de pago | Pendiente de pago (stock tomado) |
| Aprobado | Procesando, con fecha de pago (y aviso por WhatsApp) |
| Pendiente (Abitab, Redpagos) | En espera |
| Rechazado | Fallido (vuelve el stock; si reintenta y paga, pasa a Procesando) |
| Devuelto / contracargo | Reembolsado (vuelve el stock) |
| Nunca pagó en 3 horas | Cancelado por el cron (vuelve el stock) |

Para probarlo de punta a punta hay que hacer una compra real chica desde otra
cuenta de Mercado Pago (no deja pagarse a uno mismo) y después devolverla desde
Mercado Pago. Los errores quedan en `npx wrangler tail`.

## Paso 6 — Aviso de pedidos por WhatsApp (CallMeBot)

Con cada pedido nuevo el Worker manda un WhatsApp a la tienda con número,
total, método de pago, cliente (con link `wa.me`), productos y nota. Solo avisa
a la tienda, no a los clientes.

1. Desde el WhatsApp que va a recibir los avisos (`+598 94 319 604`), agendar el
   contacto de CallMeBot (el número cambia seguido: confirmarlo en
   https://www.callmebot.com/blog/free-api-whatsapp-messages/).
2. Mandarle: `I allow callmebot to send me messages`
3. Responde con la **apikey**: cargarla con `npx wrangler secret put CALLMEBOT_APIKEY`
   y el número con `npx wrangler secret put CALLMEBOT_PHONE` (`59894319604`).

Sin esos dos secrets no se manda nada. Si CallMeBot falla, el pedido se crea igual.

## Paso 7 — Frontend

`git push` a `main` y GitHub Actions compila y publica en Pages
(**Settings → Pages → Source: GitHub Actions**, una sola vez). La URL del
Worker está en `PROXY_URL`, `src/scripts/config.js`.

## Cupones

No tienen pantalla en el panel todavía. Se cargan con SQL:

```bash
npx wrangler d1 execute lupaecoart --remote --command "INSERT INTO coupons (code, discount_type, amount, usage_limit, date_expires) VALUES ('VERANO10', 'percent', 10, 100, '2027-03-01T03:00:00Z')"
```

`discount_type`: `percent` o `fixed_cart` (monto fijo en pesos). Opcionales:
`usage_limit`, `minimum_amount`, `date_expires`. Para apagar uno: `UPDATE coupons SET active = 0 WHERE code = 'VERANO10'`.

## Recuperar un producto eliminado

Eliminar desde el panel lo deja con estado `trash`:

```bash
npx wrangler d1 execute lupaecoart --remote --command "UPDATE products SET status = 'draft' WHERE id = 12"
```

## Respaldo

D1 guarda 7 días de historial en el plan gratis (Time Travel): `npx wrangler d1 time-travel info lupaecoart`.
Para una copia propia: `npx wrangler d1 export lupaecoart --remote --output respaldo.sql`.

## Probar en local

Ver "Desarrollo local" en el `README.md`.
