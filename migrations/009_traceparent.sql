-- Rastreio W3C (traceparent) da última requisição que mudou a reserva: o evento de webhook continua o mesmo
-- rastreio. Coluna anulável e sem DEFAULT: só muda o catálogo, sem reescrever a tabela. Uma tabela por
-- migration (transação), para não segurar a trava de bookings esperando a de webhook_deliveries; o
-- lock_timeout evita que a migration fique na fila atrás de uma transação longa travando as reservas.
SET LOCAL lock_timeout = '3s';
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS traceparent text;
