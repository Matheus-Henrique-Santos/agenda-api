import { createHmac, randomBytes } from 'node:crypto';
import type pg from 'pg';
import type { Config } from './config.js';
import type { Db } from './db.js';
import type { Metrics } from './metrics.js';
import { describeNetworkError, postJson } from './netguard.js';
import { childSpan, formatTraceparent, logBindings, parseTraceparent, type Logger } from './tracing.js';

export const WEBHOOK_EVENTS = ['booking.created', 'booking.moved', 'booking.cancelled', 'booking.reminder'] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];
export const MAX_DELIVERY_ATTEMPTS = 8;
const TIMEOUT_MS = 10_000;
/** Entregas ao mesmo tempo no processo e, dentro delas, quantas podem ser de um mesmo webhook. */
const MAX_IN_FLIGHT = 50;
export const MAX_IN_FLIGHT_PER_WEBHOOK = 5;

/** Rede privada só é aceita fora de produção (dev/testes com receptor local) ou se liberada explicitamente. */
export function webhooksAllowPrivate(config: Pick<Config, 'APP_ENV' | 'WEBHOOKS_ALLOW_PRIVATE'>): boolean {
  return config.WEBHOOKS_ALLOW_PRIVATE ?? config.APP_ENV !== 'production';
}

export function generateSecret(): string {
  return `whsec_${randomBytes(24).toString('base64url')}`;
}

/**
 * Cabeçalho X-Agenda-Signature: "t=<unix>,v1=<hex HMAC-SHA256(segredo, `${t}.${corpo}`)>" — o mesmo
 * formato que o WebhookSignature do Torque confere (tolerância de alguns minutos no t).
 */
export function sign(secret: string, corpo: string, t: number): string {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${corpo}`).digest('hex')}`;
}

/** Espera até a próxima tentativa: 30 s, 1 min, 2 min… (dobra a cada falha, teto de 6 h). */
export function backoffSeconds(tentativas: number): number {
  return Math.min(30 * 2 ** Math.max(0, tentativas - 1), 6 * 3600);
}

/**
 * Agenda o evento para cada webhook ativo do cliente que o assina. Chamado dentro da transação que muda a
 * reserva: se ela volta, o evento some junto. `traceparent` é o trecho que gerou o evento (a requisição ou
 * o lembrete): cada tentativa de entrega abre um trecho filho dele.
 */
export async function enqueueEvent(
  tx: Pick<pg.PoolClient, 'query'>,
  clientId: string,
  event: WebhookEvent,
  data: Record<string, unknown>,
  traceparent: string | null = null,
): Promise<void> {
  await tx.query(
    `INSERT INTO webhook_deliveries (webhook_id, event, payload, traceparent)
     SELECT w.id, $2, jsonb_build_object('created_at', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), 'data', $3::jsonb), $4
       FROM webhooks w WHERE w.client_id = $1 AND w.active AND $2 = ANY (w.events)`,
    [clientId, event, JSON.stringify(data), traceparent],
  );
}

/** Corpo entregue: {id, type, created_at, data}. É o mesmo em todas as tentativas da entrega. */
export function deliveryBody(id: string, event: string, payload: { created_at: string; data: unknown }): string {
  return JSON.stringify({ id, type: event, created_at: payload.created_at, data: payload.data });
}

interface DeliveryRow {
  id: string;
  webhook_id: string;
  event: string;
  payload: { created_at: string; data: unknown };
  attempts: number;
  url: string;
  secret: string;
  traceparent: string | null;
}

type DeliveryDeps = {
  db: Db;
  config: Pick<Config, 'APP_ENV' | 'WEBHOOKS_ALLOW_PRIVATE'>;
  metrics?: Metrics;
  /** Uma linha por tentativa, com trace_id/span_id do trecho da entrega (sem URL nem segredo). */
  log?: Logger;
};

/**
 * Reserva até `limite` entregas vencidas (SKIP LOCKED: vários processos não enviam a mesma), no máximo
 * MAX_IN_FLIGHT_PER_WEBHOOK por webhook, descontadas as que ele já tem em andamento. Assim um receptor que não
 * responde ocupa só as vagas dele, e quem tem menos entregas em andamento vem primeiro. Se o processo cair no meio, a entrega volta a vencer em 5 minutos.
 */
async function claimDue(db: Db, limite: number, emAndamento: Record<string, number> = {}): Promise<DeliveryRow[]> {
  const { rows } = await db.query<DeliveryRow>(
    `UPDATE webhook_deliveries d SET attempts = d.attempts + 1, next_attempt_at = now() + interval '5 minutes'
       FROM webhooks w
      WHERE d.webhook_id = w.id
        AND d.id IN (SELECT vencida.id
                       FROM webhooks ativo
                      CROSS JOIN LATERAL (
                            SELECT p.id, p.next_attempt_at FROM webhook_deliveries p
                             WHERE p.webhook_id = ativo.id AND p.status = 'pending' AND p.next_attempt_at <= now()
                             ORDER BY p.next_attempt_at
                             LIMIT GREATEST($2::int - COALESCE(($3::jsonb ->> ativo.id::text)::int, 0), 0)
                               FOR UPDATE SKIP LOCKED) vencida
                      WHERE ativo.active
                      ORDER BY COALESCE(($3::jsonb ->> ativo.id::text)::int, 0)
                               + row_number() OVER (PARTITION BY ativo.id ORDER BY vencida.next_attempt_at),
                               vencida.next_attempt_at
                      LIMIT $1)
      RETURNING d.id, d.webhook_id, d.event, d.payload, d.attempts, w.url, w.secret, d.traceparent`,
    [limite, MAX_IN_FLIGHT_PER_WEBHOOK, JSON.stringify(emAndamento)],
  );
  return rows;
}

/**
 * Envia uma entrega reservada e grava o resultado: entregue, nova tentativa ou desistência. Se o webhook foi
 * desativado durante o envio, a falha é definitiva: uma pendência dele nunca mais seria buscada.
 */
async function deliver(deps: DeliveryDeps, entrega: DeliveryRow, agora: () => number = Date.now): Promise<void> {
  const corpo = deliveryBody(entrega.id, entrega.event, entrega.payload);
  // Entrega gravada antes do rastreio (ou com valor estranho) abre rastreio novo.
  const trecho = childSpan(parseTraceparent(entrega.traceparent));
  const inicio = performance.now();
  let status: number | null = null;
  let erro: string | null = null;
  try {
    status = await postJson(
      entrega.url,
      {
        'content-type': 'application/json',
        'user-agent': 'agenda-api-webhooks',
        'x-agenda-event': entrega.event,
        'x-agenda-delivery': entrega.id,
        'x-agenda-signature': sign(entrega.secret, corpo, Math.floor(agora() / 1000)),
        traceparent: formatTraceparent(trecho),
      },
      corpo,
      { timeoutMs: TIMEOUT_MS, allowPrivate: webhooksAllowPrivate(deps.config) },
    );
  } catch (e) {
    erro = describeNetworkError(e);
  }
  const segundos = (performance.now() - inicio) / 1000;
  const entregue = status !== null && status >= 200 && status < 300;
  const esgotou = entrega.attempts >= MAX_DELIVERY_ATTEMPTS;
  const resultado = entregue ? 'delivered' : esgotou ? 'failed' : 'retry';
  deps.metrics?.deliveries.inc({ event: entrega.event, result: resultado });
  deps.metrics?.deliveryDuration.observe({ result: resultado }, segundos);
  const linha = {
    ...logBindings(trecho),
    delivery_id: entrega.id,
    event: entrega.event,
    attempt: entrega.attempts,
    status,
    duration_ms: Math.round(segundos * 1000),
  };
  if (entregue) {
    deps.log?.info(linha, 'webhook entregue');
    await deps.db.query(
      "UPDATE webhook_deliveries SET status = 'delivered', delivered_at = now(), last_status = $2, last_error = NULL WHERE id = $1",
      [entrega.id, status],
    );
    return;
  }
  deps.log?.warn({ ...linha, error: erro ?? `HTTP ${status}`, will_retry: !esgotou }, 'falha ao entregar webhook');
  await deps.db.query(
    `UPDATE webhook_deliveries
        SET status = CASE WHEN (SELECT active FROM webhooks WHERE id = webhook_id) THEN $2 ELSE 'failed' END,
            last_status = $3, last_error = $4, next_attempt_at = now() + make_interval(secs => $5)
      WHERE id = $1`,
    [entrega.id, esgotou ? 'failed' : 'pending', status, erro ?? `HTTP ${status}`, backoffSeconds(entrega.attempts)],
  );
}

/** Uma rodada: reserva até `limite` entregas vencidas, tenta todas e devolve quantas foram. */
export async function deliverDue(deps: DeliveryDeps, limite = 20, agora: () => number = Date.now): Promise<number> {
  const entregas = await claimDue(deps.db, limite);
  await Promise.all(entregas.map((entrega) => deliver(deps, entrega, agora)));
  return entregas.length;
}

/**
 * Laço de entrega do processo `serve`: cada vaga que abre é preenchida na hora, sem esperar a entrega mais lenta.
 * Devolve a função que para o laço (espera as entregas em andamento).
 */
export function startDeliveryLoop(deps: DeliveryDeps, intervaloMs: number, log: (m: string, e: unknown) => void): () => Promise<void> {
  let parado = false;
  const emAndamento = new Map<Promise<void>, string>();

  const preencherVagas = async (): Promise<number> => {
    const vagas = MAX_IN_FLIGHT - emAndamento.size;
    if (vagas <= 0) return 0;
    const porWebhook: Record<string, number> = {};
    for (const id of emAndamento.values()) porWebhook[id] = (porWebhook[id] ?? 0) + 1;
    const entregas = await claimDue(deps.db, vagas, porWebhook);
    for (const entrega of entregas) {
      const envio: Promise<void> = deliver(deps, entrega)
        .catch((erro) => log('falha ao gravar a entrega de um webhook', erro))
        .finally(() => {
          emAndamento.delete(envio);
          deps.metrics?.deliveriesInFlight.set(emAndamento.size);
        });
      emAndamento.set(envio, entrega.webhook_id);
    }
    deps.metrics?.deliveriesInFlight.set(emAndamento.size);
    return entregas.length;
  };

  const ciclo = (async () => {
    while (!parado) {
      let novas = 0;
      try {
        novas = await preencherVagas();
      } catch (erro) {
        log('falha ao entregar webhooks', erro);
      }
      if (novas > 0) continue;
      let timer: NodeJS.Timeout | undefined;
      const intervalo = new Promise<void>((r) => (timer = setTimeout(r, intervaloMs)));
      await Promise.race([intervalo, ...emAndamento.keys()]);
      clearTimeout(timer);
    }
    await Promise.all(emAndamento.keys());
  })();
  return async () => {
    parado = true;
    await ciclo;
  };
}
