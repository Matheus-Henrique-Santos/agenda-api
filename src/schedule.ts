import { DateTime } from 'luxon';
import type { FastifyRequest } from 'fastify';
import type pg from 'pg';
import type { Schedule } from './availability.js';
import { closedDatesFrom, type HolidayProvider, type RemoteHoliday } from './holiday-provider.js';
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
  holiday_calendar: string | null;
}

export interface ScheduleOptions {
  /** Reserva que está sendo movida: não conta como ocupação. */
  excludeBooking?: string;
  holidays?: HolidayProvider | null;
  /** Chamado quando o calendario-api falha e a agenda cai nos feriados embutidos (fail-open). */
  onHolidayFallback?: (erro: unknown, contexto: { resource_id: string; calendar: string; year: number }) => void;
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
  { excludeBooking, holidays, onHolidayFallback }: ScheduleOptions = {},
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
    const embutidos = await holidaysOf(db, clientId, ano, uf);
    const remotos = recurso.holiday_calendar && holidays ? await remoteClosed(holidays, recurso, uf, ano, onHolidayFallback) : null;
    if (remotos) {
      // O calendário do serviço substitui nacionais e estaduais; os feriados do cliente continuam valendo.
      for (const data of remotos) fechados.add(data);
      for (const f of embutidos) if (f.type === 'client') fechados.add(f.date);
      continue;
    }
    for (const f of embutidos) {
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

/** Feriado que fecha o recurso nesta data local. Sem expediente cadastrado, feriado não fecha. */
export async function closedByHoliday(
  db: Executor,
  clientId: string,
  recurso: ScheduledResource,
  data: string,
  opcoes: ScheduleOptions = {},
): Promise<boolean> {
  const dia = DateTime.fromISO(data, { zone: recurso.timezone });
  const agenda = await loadSchedule(db, clientId, recurso, dia, dia, opcoes);
  return agenda.weekly.size > 0 && agenda.closedDates.has(data);
}

/**
 * Fotografia dos feriados do recurso no período, buscada fora da transação. A falha também fica guardada:
 * dentro da transação ela vira os feriados embutidos na hora, sem nova espera. Só volta ao serviço se o
 * calendário ou a UF do recurso mudar entre a busca e a trava.
 */
export async function holidaySnapshot(
  provider: HolidayProvider,
  recurso: Pick<ScheduledResource, 'timezone' | 'uf' | 'holiday_calendar'>,
  from: DateTime,
  to: DateTime,
): Promise<HolidayProvider> {
  const calendario = recurso.holiday_calendar;
  if (!calendario) return provider;
  const uf = recurso.uf && isUf(recurso.uf) ? recurso.uf : null;
  const chave = (c: string, u: string | null, ano: number) => `${c}|${u ?? ''}|${ano}`;
  const guardados = new Map<string, () => RemoteHoliday[]>();
  for (let ano = from.setZone(recurso.timezone).year; ano <= to.setZone(recurso.timezone).year; ano++) {
    try {
      const lista = await provider.holidays(calendario, uf, ano);
      guardados.set(chave(calendario, uf, ano), () => lista);
    } catch (erro) {
      guardados.set(chave(calendario, uf, ano), () => {
        throw erro;
      });
    }
  }
  return {
    name: provider.name,
    holidays: async (c, u, ano) => {
      const guardado = guardados.get(chave(c, u, ano));
      return guardado ? guardado() : provider.holidays(c, u, ano);
    },
  };
}

/** Dias fechados no calendario-api, ou null se ele falhar (a agenda segue com os feriados embutidos). */
async function remoteClosed(
  provider: HolidayProvider,
  recurso: ScheduledResource,
  uf: string | null,
  ano: number,
  onFallback: ScheduleOptions['onHolidayFallback'],
): Promise<string[] | null> {
  const calendario = recurso.holiday_calendar!;
  try {
    return closedDatesFrom(await provider.holidays(calendario, uf, ano), recurso.closed_on_optional_holidays);
  } catch (erro) {
    onFallback?.(erro, { resource_id: recurso.id, calendar: calendario, year: ano });
    return null;
  }
}

/** Log de aviso quando o calendario-api falha: a requisição segue com os feriados embutidos. */
export const avisoDeFeriados =
  (request: Pick<FastifyRequest, 'log'>): NonNullable<ScheduleOptions['onHolidayFallback']> =>
  (erro, contexto) =>
    request.log.warn({ err: erro, ...contexto }, 'calendario-api indisponível: usando os feriados embutidos');
