import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { DateTime } from 'luxon';
import { z } from 'zod';
import type { Deps } from '../app.js';
import { authenticate, requireScope } from '../auth.js';
import { availableSlots } from '../availability.js';
import { isUf } from '../holidays.js';
import { ProblemError } from '../problem.js';
import type { Interval } from '../time.js';
import { holidaysOf } from './holidays.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_RANGE_DAYS = 62;

interface ResourceRow {
  id: string;
  capacity: number;
  timezone: string;
  uf: string | null;
  slot_minutes: number;
  closed_on_optional_holidays: boolean;
  active: boolean;
}

export function availabilityRoutes({ db }: Deps): FastifyPluginAsync {
  return async (instancia) => {
    const app = instancia.withTypeProvider<ZodTypeProvider>();
    app.addHook('onRequest', authenticate(db));

    app.get(
      '/v1/availability',
      {
        preHandler: requireScope('resources:read'),
        schema: {
          querystring: z
            .object({
              resource: z.string(),
              from: z.iso.datetime({ offset: true }),
              to: z.iso.datetime({ offset: true }),
              duration: z.coerce.number().int().min(5).max(1440),
            })
            .strict(),
        },
      },
      async (request) => {
        const { resource, duration } = request.query;
        const from = DateTime.fromISO(request.query.from, { setZone: true });
        const to = DateTime.fromISO(request.query.to, { setZone: true });
        if (to <= from) throw new ProblemError(422, 'invalid_range', '"to" precisa ser depois de "from".');
        if (to.diff(from, 'days').days > MAX_RANGE_DAYS) {
          throw new ProblemError(422, 'invalid_range', `Consulte no máximo ${MAX_RANGE_DAYS} dias por vez.`);
        }
        const { rows } = UUID.test(resource)
          ? await db.query<ResourceRow>(
              `SELECT id, capacity, timezone, uf, slot_minutes, closed_on_optional_holidays, active
               FROM resources WHERE id = $1 AND client_id = $2`,
              [resource, request.client.id],
            )
          : { rows: [] as ResourceRow[] };
        const recurso = rows[0];
        if (!recurso) throw new ProblemError(404, 'resource_not_found', 'Recurso não encontrado.');
        if (!recurso.active) return { data: [] };

        const zona = recurso.timezone;
        const inicioLocal = from.setZone(zona);
        const fimLocal = to.setZone(zona);
        const [horas, excecoes] = await Promise.all([
          db.query<{ weekday: number; start_minute: number; end_minute: number }>(
            'SELECT weekday, start_minute, end_minute FROM resource_hours WHERE resource_id = $1 ORDER BY weekday, start_minute',
            [recurso.id],
          ),
          db.query<{ date: string; intervals: Interval[] }>(
            `SELECT to_char(date, 'YYYY-MM-DD') AS date, intervals FROM resource_exceptions
             WHERE resource_id = $1 AND date BETWEEN $2 AND $3`,
            [recurso.id, inicioLocal.toISODate(), fimLocal.toISODate()],
          ),
        ]);
        const semanal = new Map<number, Interval[]>();
        for (const h of horas.rows) semanal.set(h.weekday, [...(semanal.get(h.weekday) ?? []), { start: h.start_minute, end: h.end_minute }]);

        const fechados = new Set<string>();
        for (let ano = inicioLocal.year; ano <= fimLocal.year; ano++) {
          const uf = recurso.uf && isUf(recurso.uf) ? recurso.uf : null;
          for (const f of await holidaysOf(db, request.client.id, ano, uf)) {
            if (f.type !== 'optional' || recurso.closed_on_optional_holidays) fechados.add(f.date);
          }
        }

        const data = availableSlots(
          {
            timezone: zona,
            slotMinutes: recurso.slot_minutes,
            capacity: recurso.capacity,
            weekly: semanal,
            exceptions: new Map(excecoes.rows.map((e) => [e.date, e.intervals])),
            closedDates: fechados,
            busy: [],
          },
          from,
          to,
          duration,
        );
        return { data };
      },
    );
  };
}
