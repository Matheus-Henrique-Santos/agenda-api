import { DateTime } from 'luxon';
import type pg from 'pg';
import type { Schedule } from './availability.js';
import { isUf } from './holidays.js';
import { holidaysOf } from './routes/holidays.js';
import type { Interval } from './time.js';

type Executor = Pick<pg.PoolClient, 'query'>;

export interface ScheduledResource {
  id: string;
  capacity: number;
  timezone: string;
  uf: string | null;
  slot_minutes: number;
  closed_on_optional_holidays: boolean;
}

/**
 * Monta a agenda do recurso entre from e to: expediente, exceções das datas, feriados que valem para ele
 * e as reservas confirmadas que se sobrepõem ao período (menos `excludeBooking`, a que está sendo movida).
 * Dentro de uma transação com a trava do recurso, as reservas lidas são as definitivas.
 */
export async function loadSchedule(
  db: Executor,
  clientId: string,
  recurso: ScheduledResource,
  from: DateTime,
  to: DateTime,
  excludeBooking?: string,
): Promise<Schedule> {
  const zona = recurso.timezone;
  const inicioLocal = from.setZone(zona);
  const fimLocal = to.setZone(zona);
  const horas = await db.query<{ weekday: number; start_minute: number; end_minute: number }>(
    'SELECT weekday, start_minute, end_minute FROM resource_hours WHERE resource_id = $1 ORDER BY weekday, start_minute',
    [recurso.id],
  );
  const excecoes = await db.query<{ date: string; intervals: Interval[] }>(
    `SELECT to_char(date, 'YYYY-MM-DD') AS date, intervals FROM resource_exceptions
     WHERE resource_id = $1 AND date BETWEEN $2 AND $3`,
    [recurso.id, inicioLocal.toISODate(), fimLocal.toISODate()],
  );
  const reservas = await db.query<{ starts_at: Date; ends_at: Date }>(
    `SELECT starts_at, ends_at FROM bookings
     WHERE resource_id = $1 AND status = 'confirmed' AND starts_at < $3 AND ends_at > $2 AND id IS DISTINCT FROM $4`,
    [recurso.id, from.toJSDate(), to.toJSDate(), excludeBooking ?? null],
  );

  const semanal = new Map<number, Interval[]>();
  for (const h of horas.rows) semanal.set(h.weekday, [...(semanal.get(h.weekday) ?? []), { start: h.start_minute, end: h.end_minute }]);

  const fechados = new Set<string>();
  const uf = recurso.uf && isUf(recurso.uf) ? recurso.uf : null;
  for (let ano = inicioLocal.year; ano <= fimLocal.year; ano++) {
    for (const f of await holidaysOf(db, clientId, ano, uf)) {
      if (f.type !== 'optional' || recurso.closed_on_optional_holidays) fechados.add(f.date);
    }
  }

  return {
    timezone: zona,
    slotMinutes: recurso.slot_minutes,
    capacity: recurso.capacity,
    weekly: semanal,
    exceptions: new Map(excecoes.rows.map((e) => [e.date, e.intervals])),
    closedDates: fechados,
    busy: reservas.rows.map((r) => ({ start: DateTime.fromJSDate(r.starts_at), end: DateTime.fromJSDate(r.ends_at) })),
  };
}
