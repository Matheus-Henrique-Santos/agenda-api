-- A fila de entrega escolhe as vencidas de cada webhook em separado (um receptor parado não ocupa a vez dos
-- outros): este índice acha as pendentes de um webhook sem passar pelo histórico de entregues.
CREATE INDEX webhook_deliveries_pending_by_webhook ON webhook_deliveries (webhook_id, next_attempt_at) WHERE status = 'pending';
DROP INDEX webhook_deliveries_due;
