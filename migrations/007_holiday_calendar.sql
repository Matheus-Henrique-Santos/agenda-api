-- Calendário de feriados do recurso no calendario-api (HOLIDAY_DRIVER=calendario-api):
-- national, banking (ANBIMA) ou ca:<id> (calendário próprio). NULL = só os feriados embutidos.
ALTER TABLE resources
  ADD COLUMN holiday_calendar text
  CHECK (holiday_calendar ~ '^(national|banking|ca:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$');
