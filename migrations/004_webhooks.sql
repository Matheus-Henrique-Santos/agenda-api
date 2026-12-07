-- Webhooks por cliente: eventos das reservas, assinados com HMAC-SHA256 (segredo whsec_ mostrado uma vez).
CREATE TABLE webhooks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id   uuid NOT NULL REFERENCES api_clients (id),
  url         text NOT NULL CHECK (length(url) BETWEEN 8 AND 2000),
  secret      text NOT NULL,
  events      text[] NOT NULL CHECK (cardinality(events) > 0),
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX webhooks_client ON webhooks (client_id) WHERE active;

-- Uma linha por (evento × webhook interessado), gravada na MESMA transação da mudança da reserva:
-- não existe evento de reserva que não foi confirmada, nem reserva confirmada sem o evento.
CREATE TABLE webhook_deliveries (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  webhook_id       uuid NOT NULL REFERENCES webhooks (id),
  event            text NOT NULL,
  payload          jsonb NOT NULL,
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed')),
  attempts         integer NOT NULL DEFAULT 0,
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  last_status      integer,
  last_error       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  delivered_at     timestamptz
);
CREATE INDEX webhook_deliveries_due ON webhook_deliveries (next_attempt_at) WHERE status = 'pending';
CREATE INDEX webhook_deliveries_webhook ON webhook_deliveries (webhook_id, created_at DESC);
