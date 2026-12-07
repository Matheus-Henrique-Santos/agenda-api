-- Varredura das Idempotency-Key vencidas (TTL padrão 24 h) sem varrer a tabela inteira.
CREATE INDEX idempotency_keys_created_at ON idempotency_keys (created_at);
