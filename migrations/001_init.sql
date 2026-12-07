CREATE TABLE api_clients (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  key_prefix  text NOT NULL,
  key_hash    bytea NOT NULL UNIQUE,
  scopes      text[] NOT NULL DEFAULT '{}',
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- O seed dev (cliente "Matheus") é único: rodar o seed de novo não duplica.
CREATE UNIQUE INDEX api_clients_dev_seed ON api_clients (name) WHERE key_prefix = 'ag_dev_';

-- Idempotency-Key por cliente: guarda a impressão digital do pedido e a resposta para repetir igual.
CREATE TABLE idempotency_keys (
  client_id    uuid NOT NULL REFERENCES api_clients (id),
  key          text NOT NULL CHECK (length(key) BETWEEN 1 AND 200),
  fingerprint  char(64) NOT NULL,
  status_code  smallint,
  response     jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (client_id, key)
);

-- Recurso = o que é reservado: profissional, box da oficina, sala, equipamento.
CREATE TABLE resources (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id     uuid NOT NULL REFERENCES api_clients (id),
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  external_ref  text CHECK (length(external_ref) BETWEEN 1 AND 200),
  capacity      integer NOT NULL DEFAULT 1 CHECK (capacity BETWEEN 1 AND 1000),
  timezone      text NOT NULL DEFAULT 'America/Sao_Paulo',
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX resources_client_id ON resources (client_id, id);
-- external_ref identifica o recurso no sistema de origem: um por cliente.
CREATE UNIQUE INDEX resources_client_external_ref ON resources (client_id, external_ref) WHERE external_ref IS NOT NULL;

-- Expediente semanal: vários intervalos por dia (ex.: 08:00–12:00 e 13:00–18:00). weekday 0 = domingo.
CREATE TABLE resource_hours (
  resource_id   uuid NOT NULL REFERENCES resources (id) ON DELETE CASCADE,
  weekday       smallint NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  start_minute  smallint NOT NULL CHECK (start_minute BETWEEN 0 AND 1439),
  end_minute    smallint NOT NULL CHECK (end_minute BETWEEN 1 AND 1440),
  CHECK (end_minute > start_minute),
  PRIMARY KEY (resource_id, weekday, start_minute)
);

-- Exceção por data: dia fechado (closed) ou horário especial (intervals substitui o expediente do dia).
CREATE TABLE resource_exceptions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  resource_id  uuid NOT NULL REFERENCES resources (id) ON DELETE CASCADE,
  date         date NOT NULL,
  closed       boolean NOT NULL,
  intervals    jsonb NOT NULL DEFAULT '[]',
  reason       text CHECK (length(reason) <= 200),
  created_at   timestamptz NOT NULL DEFAULT now(),
  CHECK (closed = (jsonb_array_length(intervals) = 0)),
  UNIQUE (resource_id, date)
);
