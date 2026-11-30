-- ==========================================
-- Metodos de cobro configurables desde el panel
-- ==========================================
-- Una fila por metodo ('mercadopago', 'bacs') con su configuracion en JSON
-- (ver worker/settings.js). El Access Token de Mercado Pago se guarda
-- encriptado con el secret SETTINGS_KEY y el panel nunca lo devuelve.
CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    date_modified TEXT NOT NULL
);
