-- ==========================================
-- Usuarios del panel: entrar con el correo y clave temporal
-- ==========================================
-- email: se puede entrar con el usuario o con el correo (como en WordPress).
-- must_change_password: la clave la generó scripts/crear-usuario.mjs y hay que
-- cambiarla en el primer ingreso; hasta entonces el Worker solo deja usar
-- /admin/me y /admin/me/password.
ALTER TABLE users ADD COLUMN email TEXT;
ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX users_email ON users (email) WHERE email IS NOT NULL;
