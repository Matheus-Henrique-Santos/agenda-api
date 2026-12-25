import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from 'prom-client';
import type { Db } from './db.js';

/**
 * Métricas Prometheus do serviço. Rótulos só com valores de um conjunto fechado (operação, código de erro,
 * rota como modelo, evento): nunca id de cliente, chave, recurso, reserva ou dado pessoal.
 */
export interface Metrics {
  registry: Registry;
  bookings: Counter<'operation' | 'result'>;
  httpDuration: Histogram<'method' | 'route' | 'status_code'>;
  deliveries: Counter<'event' | 'result'>;
  deliveryDuration: Histogram<'result'>;
  deliveriesInFlight: Gauge;
  reminders: Counter;
}

/** Contagem da fila é cacheada: vários Prometheus (ou um scrape a cada segundo) não viram uma consulta cada. */
const CACHE_FILA_MS = 5000;

/**
 * Teto de espera pela contagem da fila: banco lento, fora ou pool esgotado não pode segurar o scrape inteiro
 * (as métricas sumiriam justo no incidente). Estourou → agenda_webhook_queue_up 0 e a fila sai da resposta.
 */
const TIMEOUT_FILA_MS = 1500;

export function createMetrics(opcoes: { db?: Db; defaults?: boolean; queueTimeoutMs?: number } = {}): Metrics {
  const registry = new Registry();
  // Métricas do processo (CPU, memória, event loop, GC): só no `serve`. Nos testes, vários apps no mesmo processo.
  if (opcoes.defaults) collectDefaultMetrics({ register: registry, prefix: 'agenda_' });

  const bookings = new Counter({
    name: 'agenda_bookings_total',
    help: 'Pedidos de reserva por operação (create, update, cancel) e resultado (ok, replayed ou o code do erro).',
    labelNames: ['operation', 'result'] as const,
    registers: [registry],
  });
  const httpDuration = new Histogram({
    name: 'agenda_http_request_duration_seconds',
    help: 'Duração das requisições HTTP por método, rota (modelo, sem ids) e status.',
    labelNames: ['method', 'route', 'status_code'] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });
  const deliveries = new Counter({
    name: 'agenda_webhook_delivery_attempts_total',
    help: 'Tentativas de entrega de webhook por evento e resultado (delivered, retry, failed).',
    labelNames: ['event', 'result'] as const,
    registers: [registry],
  });
  const deliveryDuration = new Histogram({
    name: 'agenda_webhook_delivery_duration_seconds',
    help: 'Duração de cada tentativa de entrega de webhook, por resultado.',
    labelNames: ['result'] as const,
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
    registers: [registry],
  });
  const deliveriesInFlight = new Gauge({
    name: 'agenda_webhook_deliveries_in_flight',
    help: 'Entregas de webhook em andamento neste processo.',
    registers: [registry],
  });
  const reminders = new Counter({
    name: 'agenda_reminders_emitted_total',
    help: 'Lembretes (booking.reminder) emitidos.',
    registers: [registry],
  });

  const db = opcoes.db;
  if (db) {
    type Fila = { em: number; due: number; scheduled: number; oldest: number };
    let lido: Fila | null = null;
    let consulta: Promise<Fila> | null = null;
    let consultaDesde = 0;
    const prazo = opcoes.queueTimeoutMs ?? TIMEOUT_FILA_MS;
    // Os três medidores da fila saem de uma consulta só (o scrape chama os collect() ao mesmo tempo). Uma consulta
    // presa não é repetida a cada scrape: os seguintes esperam a mesma, até o prazo, sem empilhar conexões.
    const ler = async (): Promise<Fila> => {
      if (lido && Date.now() - lido.em < CACHE_FILA_MS) return lido;
      // Conexão pendurada em TCP morto pode nunca responder: depois de 30 s a consulta presa é abandonada.
      if (consulta && Date.now() - consultaDesde > 30_000) consulta = null;
      if (!consulta) consultaDesde = Date.now();
      const atual = (consulta ??= (async () => {
        // Só pendentes: o índice parcial (webhook_id, next_attempt_at) WHERE pending cobre a contagem, sem varrer o histórico.
        const { rows } = await db.query<{ due: string; scheduled: string; oldest: number | null }>(
          `SELECT count(*) FILTER (WHERE next_attempt_at <= now()) AS due,
                  count(*) FILTER (WHERE next_attempt_at > now()) AS scheduled,
                  EXTRACT(EPOCH FROM now() - min(next_attempt_at) FILTER (WHERE next_attempt_at <= now()))::float8 AS oldest
             FROM webhook_deliveries WHERE status = 'pending'`,
        );
        const linha = rows[0]!;
        lido = { em: Date.now(), due: Number(linha.due), scheduled: Number(linha.scheduled), oldest: linha.oldest ?? 0 };
        return lido;
      })().finally(() => {
        if (consulta === atual) consulta = null;
      }));
      let timer: NodeJS.Timeout | undefined;
      const estouro = new Promise<never>((_, rejeitar) => {
        timer = setTimeout(() => rejeitar(new Error(`contagem da fila passou de ${prazo} ms`)), prazo);
        timer.unref();
      });
      try {
        return await Promise.race([consulta, estouro]);
      } finally {
        clearTimeout(timer);
      }
    };
    new Gauge({
      name: 'agenda_webhook_queue',
      help:
        'Entregas de webhook pendentes no banco (todas as réplicas veem o mesmo valor: use max, não sum): due (vencidas, ' +
        'esperando vaga) e scheduled (nova tentativa agendada ou em andamento).',
      labelNames: ['state'] as const,
      registers: [registry],
      async collect() {
        this.reset();
        try {
          const atual = await ler();
          this.set({ state: 'due' }, atual.due);
          this.set({ state: 'scheduled' }, atual.scheduled);
        } catch {
          // Banco fora: a série some (melhor que um número velho); agenda_webhook_queue_up diz o motivo.
        }
      },
    });
    new Gauge({
      name: 'agenda_webhook_queue_oldest_due_seconds',
      help: 'Há quantos segundos a entrega vencida mais antiga espera (0 = nenhuma).',
      registers: [registry],
      async collect() {
        this.reset();
        try {
          this.set((await ler()).oldest);
        } catch {
          // idem
        }
      },
    });
    new Gauge({
      name: 'agenda_webhook_queue_up',
      help: '1 se a última leitura da fila no banco funcionou, 0 se falhou.',
      registers: [registry],
      async collect() {
        try {
          await ler();
          this.set(1);
        } catch {
          this.set(0);
        }
      },
    });
  }

  return { registry, bookings, httpDuration, deliveries, deliveryDuration, deliveriesInFlight, reminders };
}

/** `METRICS_ADDR` no formato `[host]:porta` (`:9464`, `127.0.0.1:9464`, `[::1]:9464`). */
export function parseMetricsAddr(valor: string): { host: string; port: number } {
  const partes = /^(?:\[([0-9a-fA-F:.]+)\]|([^:\s[\]]*)):(\d{1,5})$/.exec(valor.trim());
  const porta = partes ? Number(partes[3]) : NaN;
  if (!partes || porta > 65535) throw new Error(`METRICS_ADDR inválido: "${valor}" (use :9464 ou 127.0.0.1:9464)`);
  return { host: partes[1] ?? (partes[2] || '0.0.0.0'), port: porta };
}

/**
 * Listener separado só com GET/HEAD /metrics: a porta não é publicada no compose nem passa pelo proxy da API,
 * e quem raspa não precisa (nem deve ter) chave de cliente.
 */
export async function startMetricsServer(registry: Registry, endereco: string): Promise<{ server: Server; port: number; close: () => Promise<void> }> {
  const { host, port } = parseMetricsAddr(endereco);
  const server = createServer((request, response) => {
    const caminho = (request.url ?? '').split('?', 1)[0];
    if (caminho !== '/metrics') {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('use /metrics\n');
      return;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { allow: 'GET, HEAD' }).end();
      return;
    }
    registry
      .metrics()
      .then((texto) => {
        response.writeHead(200, { 'content-type': registry.contentType });
        response.end(request.method === 'HEAD' ? undefined : texto);
      })
      .catch(() => response.writeHead(500).end());
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 5_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  return {
    server,
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
