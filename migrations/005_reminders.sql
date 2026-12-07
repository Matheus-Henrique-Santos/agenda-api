-- Lembretes: minutos antes do início em que o recurso avisa (padrão 24 h). Vazio = sem lembrete.
ALTER TABLE resources
  ADD COLUMN reminder_offsets integer[] NOT NULL DEFAULT '{1440}'
    CHECK (cardinality(reminder_offsets) <= 5 AND 5 <= ALL (reminder_offsets) AND 43200 >= ALL (reminder_offsets));

-- Um lembrete por (reserva, antecedência, horário): a chave determinística impede repetir o envio
-- (inclusive com vários processos) e mover a reserva gera um lembrete novo para o novo horário.
CREATE TABLE booking_reminders (
  booking_id      uuid NOT NULL REFERENCES bookings (id),
  offset_minutes  integer NOT NULL,
  starts_at       timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (booking_id, offset_minutes, starts_at)
);

CREATE INDEX bookings_confirmed_starts ON bookings (starts_at) WHERE status = 'confirmed';
