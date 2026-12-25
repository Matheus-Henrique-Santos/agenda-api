import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { DateTime } from 'luxon';
import type pg from 'pg';
import { z } from 'zod';
import type { Deps } from '../app.js';
import { authenticate, requireScope } from '../auth.js';
import { fitsSchedule, maxConcurrent } from '../availability.js';
import { inTransaction, lockHolidays, lockResource } from '../db.js';
import type { HolidayProvider } from '../holiday-provider.js';
import { readIdempotencyKey, runIdempotent } from '../idempotency.js';
import { markNoop, ProblemError } from '../problem.js';
import { avisoDeFeriados, holidaySnapshot, loadSchedule, type ScheduledResource, type ScheduleOptions } from '../schedule.js';
import { isSupportedInstant } from '../time.js';
import { formatTraceparent } from '../tracing.js';
import { enqueueEvent } from '../webhooks.js';

type Executor = Pick<pg.PoolClient, 'query'>;

interface ResourceRow extends ScheduledResource {
  active: boolean;
}

export interface BookingRow {
  id: string;
  resource_id: string;
  starts_at: Date;
  ends_at: Date;
  status: 'confirmed' | 'cancelled';
  external_ref: string | null;
  metadata: Record<string, unknown>;
  cancelled_at: Date | null;
  created_at: Date;
  updated_at: Date;
  timezone: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_BOOKING_HOURS = 24;
const METADATA_MAX_BYTES = 4096;

export const SELECT_BOOKING = `SELECT b.id, b.resource_id, b.starts_at, b.ends_at, b.status, b.external_ref, b.metadata,
  b.cancelled_at, b.created_at, b.updated_at, r.timezone
  FROM bookings b JOIN resources r ON r.id = b.resource_id`;

const noFuso = (instante: Date, fuso: string) => DateTime.fromJSDate(instante, { zone: fuso }).toISO({ suppressMilliseconds: true })!;

/** Horários no fuso do recurso, com deslocamento (o mesmo formato de /v1/availability). */
export const presentBooking = (b: BookingRow) => ({
  id: b.id,
  resource_id: b.resource_id,
  starts_at: noFuso(b.starts_at, b.timezone),
  ends_at: noFuso(b.ends_at, b.timezone),
  status: b.status,
  external_ref: b.external_ref,
  metadata: b.metadata,
  cancelled_at: b.cancelled_at?.toISOString() ?? null,
  created_at: b.created_at.toISOString(),
  updated_at: b.updated_at.toISOString(),
});

const instante = z.iso.datetime({ offset: true });
const referencia = z.string().trim().min(1).max(200);
const uuid = z.string().regex(UUID, 'use o id (UUID) do recurso');
const metadados = z
  .record(z.string().max(100), z.unknown())
  .refine((m) => Buffer.byteLength(JSON.stringify(m), 'utf8') <= METADATA_MAX_BYTES, `metadata deve ter até ${METADATA_MAX_BYTES} bytes`);

const bookingNotFound = () => new ProblemError(404, 'booking_not_found', 'Reserva não encontrada.');

/** Converte e confere o período: fim depois do início e no máximo 24 horas. */
export function parsePeriod(inicioIso: string, fimIso: string): { inicio: DateTime; fim: DateTime } {
  const inicio = DateTime.fromISO(inicioIso, { setZone: true });
  const fim = DateTime.fromISO(fimIso, { setZone: true });
  if (!isSupportedInstant(inicio.toJSDate()) || !isSupportedInstant(fim.toJSDate())) {
    throw new ProblemError(422, 'invalid_range', 'Use um período entre os anos 1900 e 2200.');
  }
  if (fim <= inicio) throw new ProblemError(422, 'invalid_range', '"ends_at" precisa ser depois de "starts_at".');
  if (fim.diff(inicio, 'hours').hours > MAX_BOOKING_HOURS) {
    throw new ProblemError(422, 'invalid_range', `Uma reserva dura no máximo ${MAX_BOOKING_HOURS} horas.`);
  }
  return { inicio, fim };
}

function cursorDe(texto: string | undefined): { startsAt: Date; id: string } | undefined {
  if (texto === undefined) return undefined;
  const [iso, id] = Buffer.from(texto, 'base64url').toString('utf8').split('|');
  const quando = iso ? new Date(iso) : new Date(Number.NaN);
  if (!id || !UUID.test(id) || !isSupportedInstant(quando)) {
    throw new ProblemError(400, 'invalid_cursor', 'cursor inválido: use o next_cursor da página anterior.');
  }
  return { startsAt: quando, id };
}

const cursorPara = (b: BookingRow) => Buffer.from(`${b.starts_at.toISOString()}|${b.id}`, 'utf8').toString('base64url');

async function resourceOf(tx: Executor, clientId: string, id: string): Promise<ResourceRow> {
  const { rows } = UUID.test(id)
    ? await tx.query<ResourceRow>(
        `SELECT id, capacity, timezone, uf, slot_minutes, closed_on_optional_holidays, holiday_calendar, active
         FROM resources WHERE id = $1 AND client_id = $2`,
        [id, clientId],
      )
    : { rows: [] as ResourceRow[] };
  if (!rows[0]) throw new ProblemError(404, 'resource_not_found', 'Recurso não encontrado.');
  return rows[0];
}

async function bookingOf(tx: Executor, clientId: string, id: string, lock = false): Promise<BookingRow> {
  if (!UUID.test(id)) throw bookingNotFound();
  const { rows } = await tx.query<BookingRow>(
    `${SELECT_BOOKING} WHERE b.id = $1 AND b.client_id = $2${lock ? ' FOR UPDATE OF b' : ''}`,
    [id, clientId],
  );
  if (!rows[0]) throw bookingNotFound();
  return rows[0];
}

/**
 * Pega o recurso já com a trava: lê uma vez para conferir o dono (404 sem travar recurso alheio),
 * trava e relê — capacidade e "active" podem ter mudado enquanto a requisição esperava a trava.
 */
async function lockedResourceOf(tx: Executor, clientId: string, id: string): Promise<ResourceRow> {
  const recurso = await resourceOf(tx, clientId, id);
  await lockHolidays(tx, clientId, 'ler');
  await lockResource(tx, recurso.id);
  return resourceOf(tx, clientId, recurso.id);
}

/** Tolerância para relógios de cliente um pouco atrasados (ex.: reserva "agora" feita no balcão). */
export const PAST_TOLERANCE_MINUTES = 5;

/** Reservar (ou mover para) um horário que já começou não faz sentido e geraria lembretes inúteis. */
export function assertNotPast(inicio: DateTime, agora: DateTime = DateTime.now()): void {
  if (inicio < agora.minus({ minutes: PAST_TOLERANCE_MINUTES })) {
    throw new ProblemError(422, 'booking_in_past', 'O horário já passou: reserve um horário futuro.');
  }
}

/** Expediente, exceções e feriados (422 outside_hours) e depois capacidade (409 slot_unavailable). */
async function assertBookable(
  tx: Executor,
  clientId: string,
  recurso: ResourceRow,
  inicio: DateTime,
  fim: DateTime,
  opcoes: ScheduleOptions,
): Promise<void> {
  if (!recurso.active) throw new ProblemError(422, 'resource_inactive', 'O recurso está desativado e não aceita reservas.');
  const agenda = await loadSchedule(tx, clientId, recurso, inicio, fim, opcoes);
  if (!fitsSchedule(agenda, inicio, fim)) {
    throw new ProblemError(422, 'outside_hours', 'O horário está fora do expediente do recurso (ou cai em feriado ou dia fechado).');
  }
  if (maxConcurrent(agenda.busy, inicio, fim) >= recurso.capacity) {
    throw new ProblemError(409, 'slot_unavailable', 'O horário já está ocupado neste recurso.', { resource_id: recurso.id });
  }
}

export function bookingsRoutes({ db, holidays }: Deps): FastifyPluginAsync {
  const enviar = (reply: FastifyReply, resultado: { status: number; body: unknown; replayed: boolean }) => {
    if (resultado.replayed) reply.header('idempotent-replayed', 'true');
    return reply.code(resultado.status).send(resultado.body);
  };

  /**
   * Busca no calendario-api os feriados do período ANTES de abrir a transação: com o serviço lento, a espera não
   * segura a trava do recurso nem uma conexão do pool. Sem driver, sem calendário ou sem recurso, nada a buscar.
   */
  async function feriadosAntes(clientId: string, resourceId: string, inicio: DateTime, fim: DateTime): Promise<HolidayProvider | null> {
    if (!holidays) return null;
    const recurso = await resourceOf(db, clientId, resourceId).catch((erro: unknown) => {
      if (erro instanceof ProblemError) return null; // o 404 sai de dentro da transação, na ordem de sempre
      throw erro;
    });
    return recurso ? holidaySnapshot(holidays, recurso, inicio, fim) : holidays;
  }

  /** O mesmo para mover: destino e período são os do pedido, completados com os da reserva atual. */
  async function feriadosParaMover(
    clientId: string,
    id: string,
    corpo: { resource_id?: string | undefined; starts_at?: string | undefined; ends_at?: string | undefined },
  ): Promise<HolidayProvider | null> {
    if (!holidays || !(corpo.resource_id ?? corpo.starts_at ?? corpo.ends_at)) return holidays ?? null;
    const atual = await bookingOf(db, clientId, id);
    const inicio = DateTime.fromISO(corpo.starts_at ?? atual.starts_at.toISOString());
    const fim = DateTime.fromISO(corpo.ends_at ?? atual.ends_at.toISOString());
    // Período inválido: a transação responde o 422, sem buscar nada.
    if (fim <= inicio || fim.diff(inicio, 'hours').hours > MAX_BOOKING_HOURS) return holidays;
    return feriadosAntes(clientId, corpo.resource_id ?? atual.resource_id, inicio, fim);
  }

  return async (instancia) => {
    // POST .../cancel não tem corpo: aceita Content-Type JSON com corpo vazio em vez de responder 400.
    const padrao = instancia.getDefaultJsonParser('error', 'error');
    instancia.removeContentTypeParser('application/json');
    instancia.addContentTypeParser('application/json', { parseAs: 'string' }, (request, corpo, done) => {
      if (String(corpo).trim() === '') return done(null, undefined);
      return padrao(request, String(corpo), done);
    });

    const app = instancia.withTypeProvider<ZodTypeProvider>();
    app.addHook('onRequest', authenticate(db));
    const leitura = { preHandler: requireScope('bookings:read') };
    const escrita = { preHandler: requireScope('bookings:write') };

    app.post(
      '/v1/bookings',
      {
        ...escrita,
        schema: {
          body: z
            .object({
              resource_id: uuid,
              starts_at: instante,
              ends_at: instante,
              external_ref: referencia.nullish(),
              metadata: metadados.nullish(),
            })
            .strict(),
        },
      },
      async (request, reply) => {
        const chave = readIdempotencyKey(request.headers['idempotency-key']);
        const { resource_id, external_ref, metadata } = request.body;
        const { inicio, fim } = parsePeriod(request.body.starts_at, request.body.ends_at);
        const clientId = request.client.id;
        const rastreio = formatTraceparent(request.trace);
        const feriados = await feriadosAntes(clientId, resource_id, inicio, fim);
        const resultado = await runIdempotent(db, clientId, chave, 'POST /v1/bookings', request.body, async (tx) => {
          assertNotPast(inicio);
          const recurso = await lockedResourceOf(tx, clientId, resource_id);
          await assertBookable(tx, clientId, recurso, inicio, fim, { holidays: feriados, onHolidayFallback: avisoDeFeriados(request) });
          const { rows } = await tx.query<{ id: string }>(
            `INSERT INTO bookings (client_id, resource_id, starts_at, ends_at, external_ref, metadata, traceparent)
             VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
            [clientId, recurso.id, inicio.toJSDate(), fim.toJSDate(), external_ref ?? null, JSON.stringify(metadata ?? {}), rastreio],
          );
          const reserva = presentBooking(await bookingOf(tx, clientId, rows[0]!.id));
          await enqueueEvent(tx, clientId, 'booking.created', reserva, rastreio);
          return { status: 201, body: reserva };
        });
        if (!resultado.replayed) reply.header('location', `/v1/bookings/${resultado.body.id}`);
        return enviar(reply, resultado);
      },
    );

    app.get(
      '/v1/bookings',
      {
        ...leitura,
        schema: {
          querystring: z
            .object({
              resource: uuid.optional(),
              from: instante.optional(),
              to: instante.optional(),
              external_ref: referencia.optional(),
              status: z.enum(['confirmed', 'cancelled']).optional(),
              limit: z.coerce.number().int().min(1).max(100).default(50),
              cursor: z.string().max(300).optional(),
            })
            .strict(),
        },
      },
      async (request) => {
        const { resource, from, to, external_ref, status, limit, cursor } = request.query;
        const depois = cursorDe(cursor);
        const filtros = ['b.client_id = $1'];
        const valores: unknown[] = [request.client.id];
        const filtro = (sql: (n: string) => string, valor: unknown) => {
          valores.push(valor);
          filtros.push(sql(`$${valores.length}`));
        };
        if (resource) filtro((n) => `b.resource_id = ${n}`, resource);
        // from/to selecionam as reservas que se sobrepõem ao período.
        if (from) filtro((n) => `b.ends_at > ${n}`, new Date(from));
        if (to) filtro((n) => `b.starts_at < ${n}`, new Date(to));
        if (external_ref) filtro((n) => `b.external_ref = ${n}`, external_ref);
        if (status) filtro((n) => `b.status = ${n}`, status);
        if (depois) {
          valores.push(depois.startsAt, depois.id);
          filtros.push(`(b.starts_at, b.id) > ($${valores.length - 1}, $${valores.length})`);
        }
        valores.push(limit + 1);
        const { rows } = await db.query<BookingRow>(
          `${SELECT_BOOKING} WHERE ${filtros.join(' AND ')} ORDER BY b.starts_at, b.id LIMIT $${valores.length}`,
          valores,
        );
        const pagina = rows.slice(0, limit);
        return { data: pagina.map(presentBooking), next_cursor: rows.length > limit ? cursorPara(pagina.at(-1)!) : null };
      },
    );

    app.get('/v1/bookings/:id', { ...leitura, schema: { params: z.object({ id: z.string() }) } }, async (request) =>
      presentBooking(await bookingOf(db, request.client.id, request.params.id)),
    );

    app.patch(
      '/v1/bookings/:id',
      {
        ...escrita,
        schema: {
          params: z.object({ id: z.string() }),
          body: z
            .object({
              resource_id: uuid.optional(),
              starts_at: instante.optional(),
              ends_at: instante.optional(),
              external_ref: referencia.nullish(),
              metadata: metadados.optional(),
            })
            .strict()
            .refine((c) => Object.keys(c).length > 0, 'informe ao menos um campo'),
        },
      },
      async (request) => {
        const clientId = request.client.id;
        const corpo = request.body;
        const feriados = await feriadosParaMover(clientId, request.params.id, corpo);
        return inTransaction(db, async (tx) => {
          const atual = await bookingOf(tx, clientId, request.params.id, true);
          if (atual.status === 'cancelled') {
            throw new ProblemError(409, 'booking_cancelled', 'A reserva foi cancelada e não pode ser alterada.');
          }
          const destino = corpo.resource_id ?? atual.resource_id;
          const { inicio, fim } = parsePeriod(
            corpo.starts_at ?? atual.starts_at.toISOString(),
            corpo.ends_at ?? atual.ends_at.toISOString(),
          );
          const mudouHorario =
            destino !== atual.resource_id || +inicio.toJSDate() !== +atual.starts_at || +fim.toJSDate() !== +atual.ends_at;
          if (mudouHorario) {
            // Mover segue as regras de uma reserva nova; ela mesma não conta como ocupação.
            assertNotPast(inicio);
            const recurso = await lockedResourceOf(tx, clientId, destino);
            await assertBookable(tx, clientId, recurso, inicio, fim, { excludeBooking: atual.id, holidays: feriados, onHolidayFallback: avisoDeFeriados(request) });
          }
          await tx.query(
            `UPDATE bookings SET resource_id = $2, starts_at = $3, ends_at = $4,
               external_ref = CASE WHEN $5 THEN $6 ELSE external_ref END,
               metadata = COALESCE($7::jsonb, metadata), updated_at = now(), traceparent = $8
             WHERE id = $1`,
            [
              atual.id,
              destino,
              inicio.toJSDate(),
              fim.toJSDate(),
              corpo.external_ref !== undefined,
              corpo.external_ref ?? null,
              corpo.metadata === undefined ? null : JSON.stringify(corpo.metadata),
              formatTraceparent(request.trace),
            ],
          );
          const reserva = presentBooking(await bookingOf(tx, clientId, atual.id));
          if (mudouHorario) await enqueueEvent(tx, clientId, 'booking.moved', reserva, formatTraceparent(request.trace));
          return reserva;
        });
      },
    );

    app.post('/v1/bookings/:id/cancel', { ...escrita, schema: { params: z.object({ id: z.string() }) } }, async (request, reply) => {
      const clientId = request.client.id;
      // Idempotente: cancelar de novo devolve a mesma reserva cancelada (200).
      return inTransaction(db, async (tx) => {
        const atual = await bookingOf(tx, clientId, request.params.id, true);
        if (atual.status === 'cancelled') {
          markNoop(reply, 'already_cancelled');
          return presentBooking(atual);
        }
        const rastreio = formatTraceparent(request.trace);
        await tx.query(
          "UPDATE bookings SET status = 'cancelled', cancelled_at = now(), updated_at = now(), traceparent = $2 WHERE id = $1",
          [atual.id, rastreio],
        );
        const reserva = presentBooking(await bookingOf(tx, clientId, atual.id));
        await enqueueEvent(tx, clientId, 'booking.cancelled', reserva, rastreio);
        return reserva;
      });
    });
  };
}
