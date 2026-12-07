-- Feriados: UF do recurso (feriados estaduais), grade dos horários e se fecha nos pontos facultativos.
ALTER TABLE resources
  ADD COLUMN uf char(2) CHECK (uf IN ('AC','AL','AP','AM','BA','CE','DF','ES','GO','MA','MT','MS','MG','PA',
                                      'PB','PR','PE','PI','RJ','RN','RS','RO','RR','SC','SP','SE','TO')),
  ADD COLUMN slot_minutes smallint NOT NULL DEFAULT 15 CHECK (slot_minutes BETWEEN 5 AND 240),
  ADD COLUMN closed_on_optional_holidays boolean NOT NULL DEFAULT false;

-- Feriados do cliente (municipais, recesso, fechamentos): valem para todos os recursos dele.
-- recurring = repete todo ano no mesmo dia e mês (ex.: aniversário da cidade).
CREATE TABLE client_holidays (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id   uuid NOT NULL REFERENCES api_clients (id),
  date        date NOT NULL,
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  recurring   boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (client_id, date)
);
