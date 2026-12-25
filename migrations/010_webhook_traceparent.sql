-- Trecho que gerou cada evento (requisição ou lembrete); cada tentativa de entrega abre um trecho filho dele.
-- IF NOT EXISTS: uma versão anterior desta branch criava as duas colunas na 009.
SET LOCAL lock_timeout = '3s';
ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS traceparent text;
