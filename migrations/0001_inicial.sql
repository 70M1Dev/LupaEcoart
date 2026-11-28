-- ==========================================
-- Base de la tienda (Cloudflare D1) — reemplaza a WooCommerce
-- ==========================================
-- Se aplica con:
--   npx wrangler d1 migrations apply lupaecoart --remote   (produccion)
--   npx wrangler d1 migrations apply lupaecoart --local    (wrangler dev)

-- Categorias: los slugs tienen que coincidir con src/scripts/categories.js
CREATE TABLE categories (
    id INTEGER PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0
);

INSERT INTO categories (id, slug, name, position) VALUES
    (1, 'papeleria', 'Papelería', 1),
    (2, 'corte-laser', 'Corte láser', 2),
    (3, 'personalizados', 'Personalizados', 3),
    (4, 'reciclables', 'Reciclables', 4),
    (5, 'otros', 'Otros', 5);

-- Fotos de productos. El archivo vive en KV (binding IMAGES) bajo img:<key>.
CREATE TABLE images (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL DEFAULT '',
    type TEXT NOT NULL,
    size INTEGER NOT NULL,
    date_created TEXT NOT NULL
);

CREATE TABLE products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    search_text TEXT NOT NULL DEFAULT '',          -- nombre sin tildes ni mayusculas
    status TEXT NOT NULL DEFAULT 'publish'
        CHECK (status IN ('publish', 'draft', 'private', 'trash')),
    featured INTEGER NOT NULL DEFAULT 0,
    description TEXT NOT NULL DEFAULT '',          -- HTML simple (p, br, listas, negritas)
    regular_price TEXT NOT NULL DEFAULT '',
    sale_price TEXT NOT NULL DEFAULT '',
    manage_stock INTEGER NOT NULL DEFAULT 0,
    stock_quantity INTEGER,
    stock_status TEXT NOT NULL DEFAULT 'instock'
        CHECK (stock_status IN ('instock', 'outofstock', 'onbackorder')),
    category_id INTEGER REFERENCES categories(id),
    images TEXT NOT NULL DEFAULT '[]',             -- [{ id, key, name }] en orden
    attributes TEXT NOT NULL DEFAULT '[]',         -- [{ name, options, visible, variation }]
    personalizable INTEGER NOT NULL DEFAULT 0,
    date_created TEXT NOT NULL,
    date_modified TEXT NOT NULL
);

CREATE INDEX idx_products_status_date ON products (status, date_created);
CREATE INDEX idx_products_category ON products (category_id);

CREATE TABLE orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    status TEXT NOT NULL,
    payment_method TEXT NOT NULL,
    payment_method_title TEXT NOT NULL,
    billing TEXT NOT NULL DEFAULT '{}',
    shipping TEXT NOT NULL DEFAULT '{}',
    customer_note TEXT NOT NULL DEFAULT '',
    line_items TEXT NOT NULL DEFAULT '[]',         -- [{ product_id, name, quantity, price, subtotal, total }]
    coupon_code TEXT,
    subtotal REAL NOT NULL DEFAULT 0,
    discount_total REAL NOT NULL DEFAULT 0,
    total REAL NOT NULL DEFAULT 0,
    stock_reduced INTEGER NOT NULL DEFAULT 0,      -- 1 = el stock de sus productos ya se desconto
    search_text TEXT NOT NULL DEFAULT '',
    mp_preference_id TEXT,
    mp_payment_id TEXT,
    payment_url TEXT,
    date_created TEXT NOT NULL,
    date_modified TEXT NOT NULL,
    date_paid TEXT
);

CREATE INDEX idx_orders_status_date ON orders (status, date_created);

-- Los pedidos arrancan en el 1001: se inserta y borra uno de relleno, y
-- AUTOINCREMENT nunca reusa un numero.
INSERT INTO orders (id, status, payment_method, payment_method_title, date_created, date_modified)
    VALUES (1000, 'cancelled', 'cod', 'relleno', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
DELETE FROM orders WHERE id = 1000;

-- Cupones (sin pantalla en el panel por ahora: se cargan a mano).
CREATE TABLE coupons (
    code TEXT PRIMARY KEY,                         -- en mayusculas
    discount_type TEXT NOT NULL DEFAULT 'percent'
        CHECK (discount_type IN ('percent', 'fixed_cart')),
    amount REAL NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    usage_limit INTEGER,
    usage_count INTEGER NOT NULL DEFAULT 0,
    minimum_amount REAL NOT NULL DEFAULT 0,
    date_expires TEXT
);

-- Usuarios del panel. La clave es aleatoria de 24 letras (scripts/crear-usuario.mjs):
-- se guarda solo su SHA-256 con sal.
CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    salt TEXT NOT NULL,
    hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'shop_manager',
    active INTEGER NOT NULL DEFAULT 1,
    date_created TEXT NOT NULL
);
