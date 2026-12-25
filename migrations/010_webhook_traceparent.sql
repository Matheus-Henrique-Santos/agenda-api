-- Trecho que gerou cada evento (requisição ou lembrete); cada tentativa de entrega abre um trecho filho dele.
SET LOCAL lock_timeout = '3s';
ALTER TABLE webhook_deliveries ADD COLUMN traceparent text;
