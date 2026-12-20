import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import type pg from 'pg';
import { z } from 'zod';
import type { Deps } from '../app.js';
import { authenticate, requireScope } from '../auth.js';
import { inTransaction, lockResource } from '../db.js';
import { readIdempotencyKey, runIdempotent } from '../idempotency.js';
import { ProblemError } from '../problem.js';
import { avisoDeFeriados, closedByHoliday } from '../schedule.js';
import { HOLIDAY_CALENDAR, HolidayProviderError, type HolidayProvider } from '../holiday-provider.js';
import { isUf, UFS } from '../holidays.js';
import { findIntervalProblem, formatClock, isCalendarDate, isIanaTimeZone, parseClock, type Interval } from '../time.js';

interface ResourceRow {
  id: string;
  name: string;
  external_ref: string | null;
  capacity: number;
  timezone: string;
  uf: string | null;
  slot_minutes: number;
  closed_on_optional_holidays: boolean;
  holiday_calendar: string | null;
  reminder_offsets: number[];
  active: boolean;
  created_at: Date;
  updated_at: Date;
}

interface ExceptionRow {
  id: string;
  resource_id: string;
  date: string;
  closed: boolean;
  intervals: Interval[];
  reason: string | null;
  created_at: Date;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COLUNAS =
  'id, name, external_ref, capacity, timezone, uf, slot_minutes, closed_on_optional_holidays, holiday_calendar, reminder_offsets, active, created_at, updated_at';

export const presentResource = (r: ResourceRow) => ({
  id: r.id,
  name: r.name,
  external_ref: r.external_ref,
  capacity: r.capacity,
  timezone: r.timezone,
  uf: r.uf,
  slot_minutes: r.slot_minutes,
  closed_on_optional_holidays: r.closed_on_optional_holidays,
  holiday_calendar: r.holiday_calendar,
  reminder_offsets: r.reminder_offsets,
  active: r.active,
  created_at: r.created_at.toISOString(),
  updated_at: r.updated_at.toISOString(),
});

const presentInterval = (i: Interval) => ({ start: formatClock(i.start), end: formatClock(i.end) });

const presentException = (e: ExceptionRow) => ({
  id: e.id,
  resource_id: e.resource_id,
  date: e.date,
  closed: e.closed,
  intervals: e.intervals.map(presentInterval),
  reason: e.reason,
  created_at: e.created_at.toISOString(),
});

const nome = z.string().trim().min(1).max(120);
const referencia = z.string().trim().min(1).max(200);
const capacidade = z.number().int().min(1).max(1000);
const fuso = z.string().refine(isIanaTimeZone, 'fuso IANA inválido (ex.: America/Sao_Paulo)');
const uf = z.string().toUpperCase().refine(isUf, `UF inválida (use ${UFS.join(', ')})`);
const grade = z.number().int().min(5).max(240);
const hora = z.string().refine((t) => parseClock(t) !== null, 'use HH:MM entre 00:00 e 24:00');
const data = z.string().refine(isCalendarDate, 'use uma data válida AAAA-MM-DD');
// Antecedências do lembrete em minutos (5 min a 30 dias), sem repetir; [] desliga.
const lembretes = z
  .array(z.number().int().min(5).max(43_200))
  .max(5)
  .transform((l) => [...new Set(l)].sort((a, b) => b - a));
const intervalo = z.object({ start: hora, end: hora }).strict();
const calendarioFeriados = z
  .string()
  .trim()
  .toLowerCase()
  .regex(HOLIDAY_CALENDAR, 'use national, banking ou ca:<id do calendário próprio no calendario-api>');

/**
 * holiday_calendar só faz sentido com o driver calendario-api ligado; calendário próprio (ca:<id>)
 * precisa existir lá — senão o recurso ficaria caindo nos feriados embutidos sem ninguém perceber.
 */
async function assertHolidayCalendar(provider: HolidayProvider | null | undefined, calendario: string | null | undefined): Promise<void> {
  if (!calendario) return;
  if (!provider) {
    throw new ProblemError(422, 'holiday_driver_disabled', 'holiday_calendar exige HOLIDAY_DRIVER=calendario-api nesta instalação.');
  }
  if (!calendario.startsWith('ca:')) return;
  try {
    await provider.holidays(calendario, null, new Date().getUTCFullYear());
  } catch (erro) {
    if (erro instanceof HolidayProviderError && erro.notFound) {
      throw new ProblemError(422, 'holiday_calendar_not_found', `O calendário ${calendario} não existe no calendario-api.`);
    }
    throw new ProblemError(503, 'holiday_provider_unavailable', 'Não foi possível conferir o calendário no calendario-api. Tente de novo.');
  }
}

const toInterval = (i: { start: string; end: string }): Interval => ({ start: parseClock(i.start)!, end: parseClock(i.end)! });

function assertIntervals(intervalos: Interval[], onde: string): void {
  const problema = findIntervalProblem(intervalos);
  if (!problema) return;
  if (problema.kind === 'empty') {
    throw new ProblemError(422, 'invalid_interval', `${onde}: o fim precisa ser depois do início.`, {
      interval: presentInterval(intervalos[problema.index]!),
    });
  }
  throw new ProblemError(422, 'overlapping_intervals', `${onde}: os intervalos se sobrepõem.`, {
    intervals: [presentInterval(problema.a), presentInterval(problema.b)],
  });
}

const resourceNotFound = () => new ProblemError(404, 'resource_not_found', 'Recurso não encontrado.');

function cursorDe(texto: string | undefined): string | undefined {
  if (texto === undefined) return undefined;
  const id = Buffer.from(texto, 'base64url').toString('utf8');
  if (!UUID.test(id)) throw new ProblemError(400, 'invalid_cursor', 'cursor inválido: use o next_cursor da página anterior.');
  return id;
}

function isUniqueViolation(erro: unknown, constraint: string): boolean {
  const e = erro as { code?: string; constraint?: string };
  return e.code === '23505' && e.constraint === constraint;
}

export function resourcesRoutes({ db, holidays }: Deps): FastifyPluginAsync {
  /** Recurso do cliente (404 se não existe, é de outro cliente ou o id nem é UUID). */
  async function owned(executor: Pick<pg.PoolClient, 'query'>, clientId: string, id: string): Promise<ResourceRow> {
    if (!UUID.test(id)) throw resourceNotFound();
    const { rows } = await executor.query<ResourceRow>(
      `SELECT ${COLUNAS} FROM resources WHERE id = $1 AND client_id = $2`,
      [id, clientId],
    );
    if (!rows[0]) throw resourceNotFound();
    return rows[0];
  }

  async function externalRefTaken(clientId: string, ref: string): Promise<ProblemError> {
    const { rows } = await db.query<{ id: string }>('SELECT id FROM resources WHERE client_id = $1 AND external_ref = $2', [clientId, ref]);
    return new ProblemError(409, 'external_ref_taken', 'Já existe um recurso deste cliente com este external_ref.', {
      resource_id: rows[0]?.id ?? null,
    });
  }

  async function hoursOf(executor: Pick<pg.PoolClient, 'query'>, resourceId: string) {
    const { rows } = await executor.query<{ weekday: number; start_minute: number; end_minute: number }>(
      'SELECT weekday, start_minute, end_minute FROM resource_hours WHERE resource_id = $1 ORDER BY weekday, start_minute',
      [resourceId],
    );
    return rows.map((h) => ({ weekday: h.weekday, start: formatClock(h.start_minute), end: formatClock(h.end_minute) }));
  }

  const enviar = (reply: FastifyReply, resultado: { status: number; body: unknown; replayed: boolean }) => {
    if (resultado.replayed) reply.header('idempotent-replayed', 'true');
    return reply.code(resultado.status).send(resultado.body);
  };

  return async (instancia) => {
    const app = instancia.withTypeProvider<ZodTypeProvider>();
    app.addHook('onRequest', authenticate(db));
    const leitura = { preHandler: requireScope('resources:read') };
    const escrita = { preHandler: requireScope('resources:write') };
    const params = z.object({ id: z.string() });

    app.post(
      '/v1/resources',
      {
        ...escrita,
        schema: {
          body: z
            .object({
              name: nome,
              external_ref: referencia.nullish(),
              capacity: capacidade.default(1),
              timezone: fuso.default('America/Sao_Paulo'),
              uf: uf.nullish(),
              slot_minutes: grade.default(15),
              closed_on_optional_holidays: z.boolean().default(false),
              holiday_calendar: calendarioFeriados.nullish(),
              reminder_offsets: lembretes.default([1440]),
            })
            .strict(),
        },
      },
      async (request, reply) => {
        const chave = readIdempotencyKey(request.headers['idempotency-key']);
        const { name, external_ref, capacity, timezone, slot_minutes, closed_on_optional_holidays, holiday_calendar, reminder_offsets } = request.body;
        await assertHolidayCalendar(holidays, holiday_calendar);
        try {
          const resultado = await runIdempotent(db, request.client.id, chave, 'POST /v1/resources', request.body, async (tx) => {
            const { rows } = await tx.query<ResourceRow>(
              `INSERT INTO resources (client_id, name, external_ref, capacity, timezone, uf, slot_minutes, closed_on_optional_holidays, reminder_offsets, holiday_calendar)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING ${COLUNAS}`,
              [
                request.client.id,
                name,
                external_ref ?? null,
                capacity,
                timezone,
                request.body.uf ?? null,
                slot_minutes,
                closed_on_optional_holidays,
                reminder_offsets,
                holiday_calendar ?? null,
              ],
            );
            return { status: 201, body: presentResource(rows[0]!) };
          });
          if (!resultado.replayed) reply.header('location', `/v1/resources/${resultado.body.id}`);
          return enviar(reply, resultado);
        } catch (erro) {
          if (external_ref && isUniqueViolation(erro, 'resources_client_external_ref')) throw await externalRefTaken(request.client.id, external_ref);
          throw erro;
        }
      },
    );

    app.get(
      '/v1/resources',
      {
        ...leitura,
        schema: {
          querystring: z
            .object({
              external_ref: referencia.optional(),
              active: z.enum(['true', 'false']).optional(),
              limit: z.coerce.number().int().min(1).max(100).default(50),
              cursor: z.string().max(200).optional(),
            })
            .strict(),
        },
      },
      async (request) => {
        const { external_ref, active, limit, cursor } = request.query;
        const depois = cursorDe(cursor);
        const { rows } = await db.query<ResourceRow>(
          `SELECT ${COLUNAS} FROM resources
           WHERE client_id = $1
             AND ($2::text IS NULL OR external_ref = $2)
             AND ($3::boolean IS NULL OR active = $3)
             AND ($4::uuid IS NULL OR id > $4)
           ORDER BY id LIMIT $5`,
          [request.client.id, external_ref ?? null, active === undefined ? null : active === 'true', depois ?? null, limit + 1],
        );
        const pagina = rows.slice(0, limit);
        const proximo = rows.length > limit ? Buffer.from(pagina.at(-1)!.id, 'utf8').toString('base64url') : null;
        return { data: pagina.map(presentResource), next_cursor: proximo };
      },
    );

    app.get('/v1/resources/:id', { ...leitura, schema: { params } }, async (request) =>
      presentResource(await owned(db, request.client.id, request.params.id)),
    );

    app.patch(
      '/v1/resources/:id',
      {
        ...escrita,
        schema: {
          params,
          body: z
            .object({
              name: nome.optional(),
              external_ref: referencia.nullable().optional(),
              capacity: capacidade.optional(),
              timezone: fuso.optional(),
              uf: uf.nullable().optional(),
              slot_minutes: grade.optional(),
              closed_on_optional_holidays: z.boolean().optional(),
              holiday_calendar: calendarioFeriados.nullable().optional(),
              reminder_offsets: lembretes.optional(),
              active: z.boolean().optional(),
            })
            .strict()
            .refine((b) => Object.keys(b).length > 0, 'informe ao menos um campo'),
        },
      },
      async (request) => {
        const atual = await owned(db, request.client.id, request.params.id);
        const b = request.body;
        // Pode chamar o calendario-api: fora da transação, para não segurar a trava enquanto espera.
        if (b.holiday_calendar !== undefined && b.holiday_calendar !== atual.holiday_calendar) await assertHolidayCalendar(holidays, b.holiday_calendar);
        // Só as colunas enviadas: regravar as outras com o valor lido desfaria uma mudança simultânea.
        const campos = Object.entries(b).filter(([, valor]) => valor !== undefined);
        const colunas = campos.map(([coluna], i) => `${coluna} = $${i + 3}`);
        try {
          const { rows } = await inTransaction(db, async (tx) => {
            await lockResource(tx, atual.id);
            return tx.query<ResourceRow>(
              `UPDATE resources SET ${[...colunas, 'updated_at = now()'].join(', ')}
               WHERE id = $1 AND client_id = $2 RETURNING ${COLUNAS}`,
              [atual.id, request.client.id, ...campos.map(([, valor]) => valor)],
            );
          });
          return presentResource(rows[0]!);
        } catch (erro) {
          if (b.external_ref && isUniqueViolation(erro, 'resources_client_external_ref')) throw await externalRefTaken(request.client.id, b.external_ref);
          throw erro;
        }
      },
    );

    /** Desativa (não apaga: reservas antigas continuam apontando para ele). */
    app.delete('/v1/resources/:id', { ...escrita, schema: { params } }, async (request, reply) => {
      const atual = await owned(db, request.client.id, request.params.id);
      await inTransaction(db, async (tx) => {
        await lockResource(tx, atual.id);
        await tx.query('UPDATE resources SET active = false, updated_at = now() WHERE id = $1', [atual.id]);
      });
      return reply.code(204).send();
    });

    app.get('/v1/resources/:id/hours', { ...leitura, schema: { params } }, async (request) => {
      const recurso = await owned(db, request.client.id, request.params.id);
      return { resource_id: recurso.id, timezone: recurso.timezone, hours: await hoursOf(db, recurso.id) };
    });

    /** Substitui o expediente semanal inteiro (lista vazia = sem expediente). */
    app.put(
      '/v1/resources/:id/hours',
      {
        ...escrita,
        schema: {
          params,
          body: z
            .object({ hours: z.array(intervalo.extend({ weekday: z.number().int().min(0).max(6) }).strict()).max(7 * 12) })
            .strict(),
        },
      },
      async (request) => {
        const porDia = new Map<number, Interval[]>();
        for (const h of request.body.hours) {
          porDia.set(h.weekday, [...(porDia.get(h.weekday) ?? []), toInterval(h)]);
        }
        for (const [dia, intervalos] of porDia) assertIntervals(intervalos, `weekday ${dia}`);

        const { id } = await owned(db, request.client.id, request.params.id);
        return inTransaction(db, async (tx) => {
          await lockResource(tx, id);
          const recurso = await owned(tx, request.client.id, id);
          await tx.query('DELETE FROM resource_hours WHERE resource_id = $1', [recurso.id]);
          for (const [dia, intervalos] of porDia) {
            for (const i of intervalos) {
              await tx.query('INSERT INTO resource_hours (resource_id, weekday, start_minute, end_minute) VALUES ($1, $2, $3, $4)', [
                recurso.id,
                dia,
                i.start,
                i.end,
              ]);
            }
          }
          await tx.query('UPDATE resources SET updated_at = now() WHERE id = $1', [recurso.id]);
          return { resource_id: recurso.id, timezone: recurso.timezone, hours: await hoursOf(tx, recurso.id) };
        });
      },
    );

    app.get(
      '/v1/resources/:id/exceptions',
      { ...leitura, schema: { params, querystring: z.object({ from: data.optional(), to: data.optional() }).strict() } },
      async (request) => {
        const recurso = await owned(db, request.client.id, request.params.id);
        const { rows } = await db.query<ExceptionRow>(
          `SELECT id, resource_id, to_char(date, 'YYYY-MM-DD') AS date, closed, intervals, reason, created_at
           FROM resource_exceptions
           WHERE resource_id = $1 AND ($2::date IS NULL OR date >= $2) AND ($3::date IS NULL OR date <= $3)
           ORDER BY date`,
          [recurso.id, request.query.from ?? null, request.query.to ?? null],
        );
        return { data: rows.map(presentException) };
      },
    );

    /** Bloqueio do dia inteiro ({closed: true}) ou horário especial ({intervals}), que substitui o expediente da data. */
    app.post(
      '/v1/resources/:id/exceptions',
      {
        ...escrita,
        schema: {
          params,
          body: z
            .object({ date: data, closed: z.boolean().default(false), intervals: z.array(intervalo).max(12).default([]), reason: z.string().trim().max(200).optional() })
            .strict(),
        },
      },
      async (request, reply) => {
        const { date, closed, intervals, reason } = request.body;
        if (closed === intervals.length > 0) {
          throw new ProblemError(422, 'invalid_exception', 'Informe "closed": true (dia fechado) OU uma lista "intervals" com o horário especial.');
        }
        const lista = intervals.map(toInterval);
        assertIntervals(lista, date);
        const recurso = await owned(db, request.client.id, request.params.id);
        // Antes de gravar: se a consulta falhar, a exceção não fica criada com uma resposta de erro.
        const semEfeito =
          !closed && (await closedByHoliday(db, request.client.id, recurso, date, { holidays, onHolidayFallback: avisoDeFeriados(request) }));
        try {
          const { rows } = await inTransaction(db, async (tx) => {
            await lockResource(tx, recurso.id);
            return tx.query<ExceptionRow>(
              `INSERT INTO resource_exceptions (resource_id, date, closed, intervals, reason)
               VALUES ($1, $2, $3, $4, $5)
               RETURNING id, resource_id, to_char(date, 'YYYY-MM-DD') AS date, closed, intervals, reason, created_at`,
              [recurso.id, date, closed, JSON.stringify(lista.sort((a, b) => a.start - b.start)), reason ?? null],
            );
          });
          return reply.code(201).send({
            ...presentException(rows[0]!),
            ...(semEfeito && { warning: `${date} é feriado para este recurso: o dia continua fechado e o horário especial não o abre.` }),
          });
        } catch (erro) {
          if (isUniqueViolation(erro, 'resource_exceptions_resource_id_date_key')) {
            throw new ProblemError(409, 'exception_exists', `Já existe uma exceção em ${date} para este recurso; apague-a antes de criar outra.`);
          }
          throw erro;
        }
      },
    );

    app.delete(
      '/v1/resources/:id/exceptions/:exceptionId',
      { ...escrita, schema: { params: z.object({ id: z.string(), exceptionId: z.string() }) } },
      async (request, reply) => {
        const recurso = await owned(db, request.client.id, request.params.id);
        const id = request.params.exceptionId;
        const { rowCount } = UUID.test(id)
          ? await inTransaction(db, async (tx) => {
              await lockResource(tx, recurso.id);
              return tx.query('DELETE FROM resource_exceptions WHERE id = $1 AND resource_id = $2', [id, recurso.id]);
            })
          : { rowCount: 0 };
        if (!rowCount) throw new ProblemError(404, 'exception_not_found', 'Exceção não encontrada.');
        return reply.code(204).send();
      },
    );
  };
}
