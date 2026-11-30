# Lupa Ecoart — Tienda Online

Frontend estático hecho con **Astro + Tailwind CSS** y un backend propio en
**Cloudflare Workers** (base **D1** y fotos en **KV**), todo en planes gratis.

Hasta noviembre de 2026 el backend era WordPress + WooCommerce en Hostinger.
El Worker nuevo responde con las mismas rutas y el mismo formato que usaba
WooCommerce, por eso el frontend sigue hablando de "productos de WooCommerce"
en algunos nombres (`wcFetchJson`, `WC_CONFIG`…).

## 🏗️ Arquitectura

```
Navegador
   │
   ├── GitHub Pages ──────────► HTML/CSS/JS estático (build de Astro)
   │
   └── Cloudflare Worker ─────► D1 (productos, pedidos, cupones, usuarios)
       lupaecoart-wc-proxy       KV  (fotos de productos y archivos de personalización)
                                 Mercado Pago (cobros) · CallMeBot (aviso por WhatsApp)
```

```
astro.config.mjs         ← Config de Astro (build estático, Tailwind)
.env.example             ← Template de variables para desarrollo local
wrangler.toml            ← Config del Worker (D1, KV, cron, variables)
migrations/              ← Esquema de la base D1
worker/
├── index.js             ← Router: /products, /img, /store, /custom, /admin, /mp
├── catalog.js           ← Productos, categorías y fotos
├── store.js             ← Carrito (Cart-Token) y checkout
├── orders.js            ← Pedidos, stock y cambios de estado
├── mercadopago.js       ← Preferencias y webhook de Mercado Pago
├── personalizations.js  ← Textos y archivos que manda el cliente
├── notify.js            ← Aviso de pedidos por WhatsApp (CallMeBot)
├── auth.js              ← Login del panel
└── http.js              ← CORS, errores y utilidades
scripts/
└── crear-usuario.mjs    ← Crea un usuario del panel (o le resetea la clave)
.github/workflows/
└── deploy.yml           ← Compila el sitio y lo publica en GitHub Pages

src/
├── pages/               ← Una página por archivo; el nombre es la URL
│   ├── index.astro      ← Home con productos destacados
│   ├── productos.astro  ← Catálogo con filtros (categoría, precio, búsqueda, orden)
│   ├── producto.astro   ← Detalle de producto con galería + medidas
│   ├── carrito.astro    ← Carrito con cupones (localStorage)
│   ├── checkout.astro   ← Formulario de checkout
│   ├── pago.astro       ← Vuelta de Mercado Pago (aprobado / pendiente / no completado)
│   └── admin.astro      ← Panel de tienda (stock, productos y pedidos)
├── layouts/
│   └── BaseLayout.astro ← Head común + scripts de UI compartidos
├── components/          ← Navbar, MenuToggle, Drawer, Footer
├── styles/
│   ├── global.css       ← Paleta, tipografía y compatibilidad con Tailwind v3
│   └── admin.css        ← Clases del panel (.card, .input, .btn-primary…)
└── scripts/
    ├── config.js        ← Config de producción (pública, sin secretos)
    ├── categories.js    ← Slugs y nombres de las categorías
    ├── demo-data.js     ← Productos de ejemplo (solo modo boceto)
    ├── ui.js            ← Drawer mobile + navbar inteligente
    ├── cart.js          ← Carrito compartido (localStorage)
    ├── index.js         ← Carga productos destacados
    ├── productos.js     ← Lista con filtros
    ├── producto.js      ← Detalle + productos relacionados
    ├── carrito.js       ← Carrito + cupones
    ├── checkout.js      ← Pedidos reales a través del Worker
    ├── pago.js          ← Resultado del pago al volver de Mercado Pago
    └── admin-globals.js ← Puente de config para public/js/admin.js

public/                  ← Se copia tal cual a la raíz del sitio
├── assets/logo.svg      ← Logo (lupa + hoja)
├── js/admin.js          ← Panel de tienda (script clásico, sin bundlear)
└── CNAME
```

### Cómo se agrega una página nueva

Un archivo en `src/pages/` alcanza: `src/pages/contacto.astro` se publica en
`/contacto`. Lo de siempre (head, fuentes, estilos, drawer) ya viene del layout:

```astro
---
import BaseLayout from '../layouts/BaseLayout.astro';
import Navbar from '../components/Navbar.astro';
import Footer from '../components/Footer.astro';
---

<BaseLayout title="Contacto">
    <Navbar />
    <!-- contenido -->
    <Footer />
</BaseLayout>
```

## 🧰 Panel de tienda (`/admin`)

`https://lupaecoart.site/admin` — la dueña de la tienda entra con su **usuario o
correo** y su **clave** (el usuario se crea con `scripts/crear-usuario.mjs`, con
una clave temporal que el panel pide cambiar al entrar) y desde ahí:

- ve el catálogo completo (publicados y borradores) con buscador y filtros;
- cambia el stock en el momento (disponible / agotado / cantidad);
- crea productos nuevos y edita los existentes: fotos (se achican solas a
  1600 px), nombre, categoría, descripción, precio, oferta, medidas,
  publicado, destacado y personalizable;
- elimina productos (quedan en la base con estado `trash`, se pueden recuperar);
- ve los pedidos, les cambia el estado y descarga las personalizaciones.

Los cambios se ven en la tienda en el momento.

**Modo prueba local:** `http://localhost:4321/admin?demo` trabaja en memoria con
los productos de `src/scripts/demo-data.js` (cualquier usuario entra, no toca la
tienda).

El panel es el único que sigue siendo un script clásico sin bundlear
(`public/js/admin.js`): `src/scripts/admin-globals.js` le deja la config en el
scope global y recién entonces lo carga. Si se lo edita, hay que subir el `?v=`
de `src/pages/admin.astro` para saltear la caché del navegador.

## 🎨 Identidad

- Color principal: `#8F9B2F` (`primary-500`; escala `primary-50` … `primary-900` definida en `src/styles/global.css`)
- Secundarios: naranja `#FCA321` (`accent`), crema `#E6EBB1` (`cream`), verde agua `#7ABFB1` (`teal`), mostaza `#A68A26` (`mustard`)
- Fondos de texto blancos, texto negro; texto blanco sobre zonas oscuras
- Botones con texto blanco en `primary-700` (oliva oscuro) para que el texto se lea bien
- Tipografía: Outfit (Google Fonts)
- Categorías: `papeleria`, `corte-laser`, `personalizados`, `reciclables`, `otros`
  (en `src/scripts/categories.js` y en la tabla `categories` de D1: tienen que coincidir)

## 👀 Modo boceto

Mientras `PROXY_URL` esté vacío, `src/scripts/config.js` carga
`src/scripts/demo-data.js` y muestra productos de ejemplo (con un aviso abajo a
la izquierda). Para desactivarlo antes: `DEMO: false`.

## 🖥️ Desarrollo local

```bash
npm install
npx wrangler d1 migrations apply lupaecoart --local   # base local, una vez
node scripts/crear-usuario.mjs prueba "Tienda de prueba" --local
npx wrangler dev --local                               # Worker en http://localhost:8787
cp .env.example .env                                   # la tienda local usa ese Worker
npm run dev                                            # http://localhost:4321
```

Las variables del Worker local van en `.dev.vars` (gitignored), por ejemplo
`ALLOWED_ORIGINS=http://localhost:4321`. La base local vive en `.wrangler/`.

## 🌐 Deploy

- **Frontend:** cada `git push` a `main` dispara `.github/workflows/deploy.yml`,
  que compila con Astro y publica `dist/` en GitHub Pages.
- **Worker:** `npx wrangler deploy`. La primera instalación (crear la base, las
  fotos, los secrets y el usuario) está en `DEPLOY.md`.

## 🔒 Seguridad

- Ningún secreto vive en el repo ni en el navegador: el token de Mercado Pago,
  los datos de la cuenta bancaria y CallMeBot son **secrets de Cloudflare**.
- Las claves del panel se guardan solo como hash con sal; la clave en texto
  queda en `.secretos/` (gitignored) para pasársela a quien la use.
- El Worker recalcula precios, stock y cupón en cada pedido: el navegador nunca
  decide un precio.
- `/store` y `/admin` rechazan orígenes fuera de `ALLOWED_ORIGINS`.
- Un aviso de Mercado Pago solo trae el id del pago: el Worker le pregunta el
  estado real a la API con el token, así que un aviso falso no marca nada como pagado.

## 🛒 Checkout y pagos

El carrito funciona con `localStorage`. Al confirmar, `src/scripts/checkout.js`
arma el pedido a través del Worker (`/store/…`), que calcula precios, stock y
cupón y crea el pedido en D1. El envío siempre se coordina con el cliente.

Métodos de pago (`PAYMENT_METHODS` en `wrangler.toml`). Mercado Pago y la
transferencia los carga la dueña en el panel (**Métodos de cobro**) y aparecen
solo si están cargados y activos:

- **Mercado Pago** (Checkout Pro, Access Token encriptado en D1): el cliente paga en
  Mercado Pago y vuelve a `/pago`. El pedido pasa a *Procesando* cuando llega el
  aviso del pago aprobado a `/mp/webhook`. Si nunca paga, a las 3 horas se
  cancela solo y el stock vuelve (cron del Worker).
- **Transferencia bancaria** (datos de la cuenta cargados en el panel): al confirmar se le
  muestran los datos de la cuenta; el pedido queda *En espera*.
- **Coordinar por WhatsApp** (`cod`): el pedido pasa a *Procesando*.

No se mandan mails: la confirmación se muestra en pantalla y la tienda escribe
por WhatsApp. Cada pedido nuevo le avisa a la tienda por WhatsApp (CallMeBot).

Los cupones viven en la tabla `coupons` de D1 (por ahora se cargan a mano, ver `DEPLOY.md`).
