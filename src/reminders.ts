import type { Db } from './db.js';
import { presentBooking, SELECT_BOOKING, type BookingRow } from './routes/bookings.js';
import type { Metrics } from './metrics.js';
import { childSpan, formatTraceparent, logBindings, type Logger } from './tracing.js';
import { enqueueEvent } from './webhooks.js';

export interface ReminderDeps {
  metrics?: Metrics;
  log?: Logger;
}

/**
 * Emite booking.reminder para as reservas confirmadas que chegaram na antecedência de lembrete do recurso
 * e ainda não começaram. Cada (reserva, antecedência, horário) é gravado uma vez em booking_reminders,
 * na mesma transação do evento: rodar de novo (ou em dois processos) não repete; mover a reserva cria
 * um lembrete para o novo horário; cancelada sai da busca. A reserva fica travada (FOR UPDATE) até o COMMIT:
 * um cancelamento em andamento é pulado (SKIP LOCKED) e, se confirmar, a reserva não volta mais na busca;
 * um cancelamento que chega depois espera o lembrete já decidido. Devolve quantos lembretes emitiu.
 * Cada lembrete abre um rastreio próprio (é uma operação nova, horas depois da reserva), levado ao webhook.
 */
export async function emitDueReminders(db: Db, limite = 200, deps: ReminderDeps = {}): Promise<number> {
  const tx = await db.connect();
  try {
    await tx.query('BEGIN');
    const { rows } = await tx.query<{ booking_id: string; client_id: string; offset_minutes: number }>(
      `INSERT INTO booking_reminders (booking_id, offset_minutes, starts_at)
       SELECT b.id, o.minutos, b.starts_at
         FROM bookings b
         JOIN resources r ON r.id = b.resource_id
         CROSS JOIN LATERAL unnest(r.reminder_offsets) AS o(minutos)
        WHERE b.status = 'confirmed'
          AND b.starts_at > now()
          AND b.starts_at <= now() + interval '30 days'
          AND b.starts_at - make_interval(mins => o.minutos) <= now()
          AND NOT EXISTS (SELECT 1 FROM booking_reminders br
                           WHERE br.booking_id = b.id AND br.offset_minutes = o.minutos AND br.starts_at = b.starts_at)
        ORDER BY b.starts_at
        LIMIT $1
          FOR UPDATE OF b SKIP LOCKED
       ON CONFLICT DO NOTHING
       RETURNING booking_id, offset_minutes,
                 (SELECT client_id FROM bookings WHERE id = booking_id) AS client_id`,
      [limite],
    );
    const emitidos: Array<{ trace: ReturnType<typeof childSpan>; booking_id: string; offset_minutes: number }> = [];
    for (const lembrete of rows) {
      const { rows: reservas } = await tx.query<BookingRow>(`${SELECT_BOOKING} WHERE b.id = $1`, [lembrete.booking_id]);
      const trace = childSpan(null);
      await enqueueEvent(
        tx,
        lembrete.client_id,
        'booking.reminder',
        { ...presentBooking(reservas[0]!), reminder_offset_minutes: lembrete.offset_minutes },
        formatTraceparent(trace),
      );
      emitidos.push({ trace, booking_id: lembrete.booking_id, offset_minutes: lembrete.offset_minutes });
    }
    await tx.query('COMMIT');
    // Só depois do COMMIT: um ROLLBACK não deixa log nem contagem de lembrete que não existiu.
    for (const { trace, ...lembrete } of emitidos) deps.log?.info({ ...logBindings(trace), ...lembrete }, 'lembrete emitido');
    deps.metrics?.reminders.inc(emitidos.length);
    return rows.length;
  } catch (erro) {
    await tx.query('ROLLBACK').catch(() => undefined);
    throw erro;
  } finally {
    tx.release();
  }
}

/** Laço de lembretes do processo `serve`; devolve a função que para o laço. */
export function startReminderLoop(
  db: Db,
  intervaloMs: number,
  log: (m: string, e: unknown) => void,
  deps: ReminderDeps = {},
): () => Promise<void> {
  let parado = false;
  let acordar: () => void = () => undefined;
  const ciclo = (async () => {
    while (!parado) {
      try {
        while (!parado && (await emitDueReminders(db, 200, deps)) > 0);
      } catch (erro) {
        log('falha ao emitir lembretes', erro);
      }
      await new Promise<void>((r) => {
        acordar = r;
        setTimeout(r, intervaloMs);
      });
    }
  })();
  return async () => {
    parado = true;
    acordar();
    await ciclo;
  };
}
