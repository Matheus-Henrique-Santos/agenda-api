-- Reservas: ocupam [starts_at, ends_at) de um recurso. Canceladas ficam para histórico e não ocupam vaga.
-- A regra de capacidade (sem sobreposição quando capacity = 1) é garantida pela API sob
-- pg_advisory_xact_lock por recurso, porque a capacidade varia por recurso.
CREATE TABLE bookings (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id     uuid NOT NULL REFERENCES api_clients (id),
  resource_id   uuid NOT NULL REFERENCES resources (id),
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  status        text NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'cancelled')),
  external_ref  text CHECK (length(external_ref) BETWEEN 1 AND 200),
  metadata      jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(metadata) = 'object'),
  cancelled_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL))
);

-- Ocupação do recurso num período (disponibilidade e checagem de capacidade).
CREATE INDEX bookings_resource_confirmed ON bookings (resource_id, starts_at, ends_at) WHERE status = 'confirmed';
-- Listagem do cliente por horário (cursor starts_at, id) e busca pela referência do sistema de origem.
CREATE INDEX bookings_client_starts ON bookings (client_id, starts_at, id);
CREATE INDEX bookings_client_external_ref ON bookings (client_id, external_ref) WHERE external_ref IS NOT NULL;
