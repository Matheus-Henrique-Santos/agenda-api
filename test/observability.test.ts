import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { FastifyInstance } from 'fastify';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createClient } from '../src/clients.js';
import { loadConfig } from '../src/config.js';
import { createPool, migrate, type Db } from '../src/db.js';
import { createMetrics, startMetricsServer, type Metrics } from '../src/metrics.js';
import { emitDueReminders } from '../src/reminders.js';
import { parseTraceparent, type Logger } from '../src/tracing.js';
import { deliverDue } from '../src/webhooks.js';

let pg: StartedPostgreSqlContainer;
let db: Db;
let app: FastifyInstance;
let metrics: Metrics;
let chave: string;
let clienteId: string;
let receptor: Server;
let urlReceptor: string;
const recebidos: Array<{ headers: IncomingHttpHeaders; body: string }> = [];
/** Linhas JSON que o pino do app escreveu. */
const linhas: Array<Record<string, unknown>> = [];

const PAI_TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const PAI_SPAN = '00f067aa0ba902b7';
const auth = (extra: Record<string, string> = {}) => ({ authorization: `Bearer ${chave}`, ...extra });

/** Logger dos laços (entrega, lembrete) que grava nas mesmas linhas, como o app.log no `serve`. */
function loggerDeTeste(base: Record<string, unknown> = {}): Logger {
  const gravar = (level: string) => (obj: object, msg: string) => linhas.push({ level, ...base, ...obj, msg });
  return { info: gravar('info'), warn: gravar('warn'), error: gravar('error'), child: (b) => loggerDeTeste({ ...base, ...b }) };
}

beforeAll(async () => {
  pg = await new PostgreSqlContainer('postgres:17-alpine').start();
  db = createPool(pg.getConnectionUri());
  await migrate(db);
  metrics = createMetrics({ db });
  const saida = new Writable({
    write(pedaco, _codificacao, pronto) {
      for (const linha of String(pedaco).split('\n').filter(Boolean)) linhas.push(JSON.parse(linha));
      pronto();
    },
  });
  app = await buildApp({ config: loadConfig({ DATABASE_URL: pg.getConnectionUri(), APP_ENV: 'test' }), db, metrics }, { logger: { stream: saida } });
  await app.ready();
  const criado = await createClient(db, 'Oficina Rastreio', ['resources:read', 'resources:write', 'bookings:read', 'bookings:write', 'webhooks:manage']);
  chave = criado.key;
  clienteId = criado.client.id;
  receptor = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      recebidos.push({ headers: req.headers, body });
      res.writeHead(200).end();
    });
  });
  await new Promise<void>((ok) => receptor.listen(0, '127.0.0.1', ok));
  urlReceptor = `http://127.0.0.1:${(receptor.address() as AddressInfo).port}/agenda`;
  expect((await app.inject({ method: 'POST', url: '/v1/webhooks', headers: auth(), payload: { url: urlReceptor } })).statusCode).toBe(201);
});

afterAll(async () => {
  await app?.close();
  await new Promise<void>((ok) => (receptor ? receptor.close(() => ok()) : ok()));
  await db?.end();
  await pg?.stop();
});

async function recurso(nome: string, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await app.inject({ method: 'POST', url: '/v1/resources', headers: auth(), payload: { name: nome, ...extra } });
  expect(r.statusCode).toBe(201);
  return r.json().id;
}

const config = () => loadConfig({ DATABASE_URL: pg.getConnectionUri(), APP_ENV: 'test' });

describe('rastreio W3C (traceparent)', () => {
  it('continua o rastreio recebido: log da requisição, reserva gravada e webhook entregue com o mesmo trace_id', async () => {
    const id = await recurso('Box rastreio');
    const pedido = await app.inject({
      method: 'POST',
      url: '/v1/bookings',
      headers: auth({ traceparent: `00-${PAI_TRACE}-${PAI_SPAN}-01` }),
      payload: { resource_id: id, starts_at: '2038-06-01T09:00:00-03:00', ends_at: '2038-06-01T10:00:00-03:00' },
    });
    expect(pedido.statusCode).toBe(201);
    const reserva = pedido.json();

    // Todas as linhas da requisição (entrada e saída) com o trace_id de quem chamou e um span_id próprio.
    const daRequisicao = linhas.filter((l) => l['trace_id'] === PAI_TRACE);
    expect(daRequisicao.map((l) => l['msg'])).toEqual(expect.arrayContaining(['incoming request', 'request completed']));
    const spans = new Set(daRequisicao.map((l) => l['span_id']));
    expect(spans.size).toBe(1);
    const [spanDaRequisicao] = [...spans] as string[];
    expect(spanDaRequisicao).toMatch(/^[0-9a-f]{16}$/);
    expect(spanDaRequisicao).not.toBe(PAI_SPAN);
    expect(JSON.stringify(daRequisicao)).not.toContain(chave);

    const { rows } = await db.query<{ traceparent: string }>('SELECT traceparent FROM bookings WHERE id = $1', [reserva.id]);
    expect(rows[0]!.traceparent).toBe(`00-${PAI_TRACE}-${spanDaRequisicao}-01`);

    recebidos.length = 0;
    while ((await deliverDue({ db, config: config(), metrics, log: loggerDeTeste() })) > 0);
    expect(recebidos).toHaveLength(1);
    const noWebhook = parseTraceparent(recebidos[0]!.headers['traceparent']);
    expect(noWebhook).toMatchObject({ traceId: PAI_TRACE, sampled: true });
    // Cada tentativa é um trecho filho: nem o span de quem chamou, nem o da requisição.
    expect([PAI_SPAN, spanDaRequisicao]).not.toContain(noWebhook!.spanId);
    const entrega = linhas.find((l) => l['msg'] === 'webhook entregue' && l['trace_id'] === PAI_TRACE);
    expect(entrega).toMatchObject({ span_id: noWebhook!.spanId, event: 'booking.created', attempt: 1, status: 200 });
    expect(JSON.stringify(entrega)).not.toContain(urlReceptor);
  });

  it('mover e cancelar regravam o rastreio da última mudança; o evento leva o dele', async () => {
    const id = await recurso('Box mudanças');
    const reserva = (
      await app.inject({
        method: 'POST',
        url: '/v1/bookings',
        headers: auth(),
        payload: { resource_id: id, starts_at: '2038-06-02T09:00:00-03:00', ends_at: '2038-06-02T10:00:00-03:00' },
      })
    ).json();
    const mover = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const cancelar = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
    await app.inject({
      method: 'PATCH',
      url: `/v1/bookings/${reserva.id}`,
      headers: auth({ traceparent: `00-${mover}-${PAI_SPAN}-00` }),
      payload: { starts_at: '2038-06-02T11:00:00-03:00', ends_at: '2038-06-02T12:00:00-03:00' },
    });
    const lido = async () => (await db.query<{ traceparent: string }>('SELECT traceparent FROM bookings WHERE id = $1', [reserva.id])).rows[0]!.traceparent;
    // Não amostrado (flags 00) continua não amostrado.
    expect(await lido()).toMatch(new RegExp(`^00-${mover}-[0-9a-f]{16}-00$`));
    await app.inject({ method: 'POST', url: `/v1/bookings/${reserva.id}/cancel`, headers: auth({ traceparent: `00-${cancelar}-${PAI_SPAN}-01` }) });
    expect(await lido()).toMatch(new RegExp(`^00-${cancelar}-`));

    recebidos.length = 0;
    while ((await deliverDue({ db, config: config() })) > 0);
    const porTipo = Object.fromEntries(recebidos.map((r) => [JSON.parse(r.body).type, parseTraceparent(r.headers['traceparent'])]));
    expect(porTipo['booking.moved']).toMatchObject({ traceId: mover, sampled: false });
    expect(porTipo['booking.cancelled']).toMatchObject({ traceId: cancelar, sampled: true });
    expect(porTipo['booking.created']!.traceId).not.toMatch(/^(a+|b+)$/);
  });

  it('traceparent inválido ou ausente → rastreio novo, sem erro', async () => {
    for (const traceparent of [
      undefined,
      'lixo',
      `00-${'0'.repeat(32)}-${PAI_SPAN}-01`,
      `00-${PAI_TRACE}-${'0'.repeat(16)}-01`,
      `ff-${PAI_TRACE}-${PAI_SPAN}-01`,
      `00-${PAI_TRACE.toUpperCase()}-${PAI_SPAN}-01`,
      `00-${PAI_TRACE}-${PAI_SPAN}-01-extra`,
    ]) {
      const antes = linhas.length;
      const r = await app.inject({ method: 'GET', url: '/v1/me', headers: auth(traceparent ? { traceparent } : {}) });
      expect(r.statusCode).toBe(200);
      const novas = linhas.slice(antes);
      const ids = new Set(novas.map((l) => l['trace_id']));
      expect(ids.size).toBe(1);
      const [id] = [...ids] as string[];
      expect(id).toMatch(/^[0-9a-f]{32}$/);
      expect(id).not.toBe(PAI_TRACE);
      expect(id).not.toBe('0'.repeat(32));
    }
  });

  it('lembrete abre rastreio próprio, logado e levado ao webhook', async () => {
    const id = await recurso('Box lembrete', { reminder_offsets: [30] });
    const daqui = new Date(Date.now() + 20 * 60_000);
    const fim = new Date(daqui.getTime() + 30 * 60_000);
    const criada = await app.inject({
      method: 'POST',
      url: '/v1/bookings',
      headers: auth({ traceparent: `00-${PAI_TRACE}-${PAI_SPAN}-01` }),
      payload: { resource_id: id, starts_at: daqui.toISOString(), ends_at: fim.toISOString() },
    });
    expect(criada.statusCode).toBe(201);
    const antes = (await metrics.reminders.get()).values[0]?.value ?? 0;
    expect(await emitDueReminders(db, 200, { metrics, log: loggerDeTeste() })).toBe(1);
    expect((await metrics.reminders.get()).values[0]!.value).toBe(antes + 1);
    const log = linhas.find((l) => l['msg'] === 'lembrete emitido' && l['booking_id'] === criada.json().id);
    expect(log?.['trace_id']).toMatch(/^[0-9a-f]{32}$/);
    expect(log?.['trace_id']).not.toBe(PAI_TRACE);

    recebidos.length = 0;
    while ((await deliverDue({ db, config: config() })) > 0);
    const lembrete = recebidos.find((r) => JSON.parse(r.body).type === 'booking.reminder');
    expect(parseTraceparent(lembrete?.headers['traceparent'])?.traceId).toBe(log?.['trace_id']);
  });

  it('500 devolve o trace_id para achar o erro no log, sem detalhe interno', async () => {
    const quebrado = await buildApp({
      config: config(),
      db: { query: async () => Promise.reject(new Error('detalhe interno do banco')) } as unknown as Db,
    });
    const r = await quebrado.inject({ method: 'GET', url: '/v1/me', headers: auth({ traceparent: `00-${PAI_TRACE}-${PAI_SPAN}-01` }) });
    expect(r.statusCode).toBe(500);
    expect(r.json()).toMatchObject({ code: 'internal_error', trace_id: PAI_TRACE });
    expect(r.body).not.toContain('detalhe interno');
    await quebrado.close();
  });
});

describe('GET /metrics (listener separado)', () => {
  it('reservas por operação e resultado, latência por rota e fila de webhooks, sem id de cliente nem dado pessoal', async () => {
    const id = await recurso('Box métricas');
    const corpo = { resource_id: id, starts_at: '2038-06-03T09:00:00-03:00', ends_at: '2038-06-03T10:00:00-03:00', external_ref: 'cliente:ana-souza' };
    const ok = await app.inject({ method: 'POST', url: '/v1/bookings', headers: auth({ 'idempotency-key': 'metricas-1' }), payload: corpo });
    expect(ok.statusCode).toBe(201);
    const repetido = await app.inject({ method: 'POST', url: '/v1/bookings', headers: auth({ 'idempotency-key': 'metricas-1' }), payload: corpo });
    expect(repetido.headers['idempotent-replayed']).toBe('true');
    const conflito = await app.inject({ method: 'POST', url: '/v1/bookings', headers: auth(), payload: { ...corpo, external_ref: null } });
    expect(conflito.json().code).toBe('slot_unavailable');
    await app.inject({ method: 'POST', url: `/v1/bookings/${ok.json().id}/cancel`, headers: auth() });
    await app.inject({ method: 'POST', url: `/v1/bookings/${ok.json().id}/cancel`, headers: auth() });
    // A entrega roda aqui mesmo: o teste não depende de outro ter entregado antes.
    while ((await deliverDue({ db, config: config(), metrics })) > 0);
    await app.inject({ method: 'GET', url: `/v1/bookings/${ok.json().id}`, headers: auth() });
    await app.inject({ method: 'GET', url: '/nao-existe' });

    const servidor = await startMetricsServer(metrics.registry, '127.0.0.1:0');
    try {
      const base = `http://127.0.0.1:${servidor.port}`;
      const resposta = await fetch(`${base}/metrics`);
      expect(resposta.status).toBe(200);
      expect(resposta.headers.get('content-type')).toContain('text/plain');
      const texto = await resposta.text();

      const valor = (serie: string) => Number(new RegExp(`^${serie.replace(/[{}"]/g, (c) => `\\${c}`)} (\\S+)$`, 'm').exec(texto)?.[1]);
      expect(valor('agenda_bookings_total{operation="create",result="ok"}')).toBeGreaterThanOrEqual(1);
      expect(valor('agenda_bookings_total{operation="create",result="replayed"}')).toBe(1);
      expect(valor('agenda_bookings_total{operation="create",result="slot_unavailable"}')).toBe(1);
      expect(valor('agenda_bookings_total{operation="cancel",result="ok"}')).toBeGreaterThanOrEqual(1);
      // Cancelar de novo devolve 200, mas não conta como cancelamento.
      expect(valor('agenda_bookings_total{operation="cancel",result="already_cancelled"}')).toBe(1);
      // A rota vai como modelo; a requisição sem rota cai em "other".
      expect(texto).toMatch(/agenda_http_request_duration_seconds_count\{method="GET",route="\/v1\/bookings\/:id",status_code="200"\} \d+/);
      expect(texto).toMatch(/agenda_http_request_duration_seconds_count\{method="GET",route="other",status_code="404"\} \d+/);
      expect(texto).toMatch(/agenda_webhook_queue\{state="due"\} \d+/);
      expect(texto).toMatch(/agenda_webhook_queue\{state="scheduled"\} \d+/);
      expect(valor('agenda_webhook_queue_up')).toBe(1);
      expect(texto).toMatch(/agenda_webhook_delivery_attempts_total\{event="booking.created",result="delivered"\} \d+/);

      for (const proibido of [clienteId, id, ok.json().id, chave, 'Oficina Rastreio', 'ana-souza', urlReceptor, PAI_TRACE]) {
        expect(texto).not.toContain(proibido);
      }

      expect((await fetch(`${base}/outra`)).status).toBe(404);
      expect((await fetch(`${base}/metrics`, { method: 'POST' })).status).toBe(405);
      // A API pública não expõe as métricas.
      expect((await app.inject({ method: 'GET', url: '/metrics' })).statusCode).toBe(404);
    } finally {
      await servidor.close();
    }
  });

  it('banco fora: a fila some da resposta e agenda_webhook_queue_up vai a 0, sem derrubar o scrape', async () => {
    const semBanco = createMetrics({ db: { query: async () => Promise.reject(new Error('ECONNREFUSED')) } as unknown as Db });
    const texto = await semBanco.registry.metrics();
    expect(texto).toMatch(/^agenda_webhook_queue_up 0$/m);
    expect(texto).not.toMatch(/agenda_webhook_queue\{/);
  });

  it('banco que não responde (ou pool esgotado): o scrape sai no prazo, sem a fila, e não empilha consultas', async () => {
    let consultas = 0;
    const preso = { query: () => (consultas++, new Promise(() => undefined)) } as unknown as Db;
    const travado = createMetrics({ db: preso, queueTimeoutMs: 200 });
    travado.bookings.inc({ operation: 'create', result: 'ok' });
    for (let i = 0; i < 2; i++) {
      const inicio = Date.now();
      const texto = await travado.registry.metrics();
      expect(Date.now() - inicio).toBeLessThan(2000);
      expect(texto).toMatch(/^agenda_webhook_queue_up 0$/m);
      expect(texto).not.toMatch(/agenda_webhook_queue\{/);
      expect(texto).toMatch(/^agenda_bookings_total\{operation="create",result="ok"\} 1$/m);
    }
    expect(consultas).toBe(1);
  });
});
