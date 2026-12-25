-- Rastreio W3C (traceparent) da última requisição que mudou a reserva e do trecho que gerou cada evento de
-- webhook: a entrega continua o mesmo rastreio. Colunas anuláveis e sem DEFAULT: só muda o catálogo, sem
-- reescrever a tabela; o lock_timeout evita que a migration fique na fila atrás de uma transação longa e
-- trave as reservas enquanto espera.
SET LOCAL lock_timeout = '3s';
ALTER TABLE bookings ADD COLUMN traceparent text;
ALTER TABLE webhook_deliveries ADD COLUMN traceparent text;
