import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { DateTime } from 'luxon';
import { z } from 'zod';
import type { Deps } from '../app.js';
import { authenticate, requireScope } from '../auth.js';
import { availableSlots, MAX_SLOTS, TooManySlotsError } from '../availability.js';
import { ProblemError } from '../problem.js';
import { avisoDeFeriados, loadSchedule } from '../schedule.js';
import { isSupportedInstant } from '../time.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_RANGE_DAYS = 62;

interface ResourceRow {
  id: string;
  capacity: number;
  timezone: string;
  uf: string | null;
  slot_minutes: number;
  closed_on_optional_holidays: boolean;
  holiday_calendar: string | null;
  active: boolean;
}

export function availabilityRoutes({ db, holidays, now = () => new Date() }: Deps): FastifyPluginAsync {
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
        if (!isSupportedInstant(from.toJSDate()) || !isSupportedInstant(to.toJSDate())) {
          throw new ProblemError(422, 'invalid_range', 'Use um período entre os anos 1900 e 2200.');
        }
        if (to <= from) throw new ProblemError(422, 'invalid_range', '"to" precisa ser depois de "from".');
        const { rows } = UUID.test(resource)
          ? await db.query<ResourceRow>(
              `SELECT id, capacity, timezone, uf, slot_minutes, closed_on_optional_holidays, holiday_calendar, active
               FROM resources WHERE id = $1 AND client_id = $2`,
              [resource, request.client.id],
            )
          : { rows: [] as ResourceRow[] };
        const recurso = rows[0];
        if (!recurso) throw new ProblemError(404, 'resource_not_found', 'Recurso não encontrado.');
        // Vale o maior entre 62 dias do fuso do recurso e 62 × 24 h: a virada do horário de verão tira ou põe uma hora.
        const teto = DateTime.max(from.setZone(recurso.timezone).plus({ days: MAX_RANGE_DAYS }), from.plus({ hours: 24 * MAX_RANGE_DAYS }));
        if (to > teto) {
          throw new ProblemError(422, 'invalid_range', `Consulte no máximo ${MAX_RANGE_DAYS} dias por vez.`);
        }
        if (!recurso.active) return { data: [] };

        // Horário que já passou não é oferecido: POST /v1/bookings o recusaria com booking_in_past.
        const desde = DateTime.max(from, DateTime.fromJSDate(now()));
        if (desde >= to) return { data: [] };
        const agenda = await loadSchedule(db, request.client.id, recurso, desde, to, { holidays, onHolidayFallback: avisoDeFeriados(request) });
        try {
          return { data: availableSlots(agenda, desde, to, duration) };
        } catch (erro) {
          if (erro instanceof TooManySlotsError) {
            throw new ProblemError(
              422,
              'window_too_large',
              `A janela tem mais de ${MAX_SLOTS} horários livres. Consulte um período menor ou uma duração maior.`,
            );
          }
          throw erro;
        }
      },
    );
  };
}
