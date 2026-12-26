#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { buildApp } from './app.js';
import { createClient, seedDevClient } from './clients.js';
import { loadConfig } from './config.js';
import { createPool, migrate } from './db.js';
import { DEV_KEY, parseScopes } from './keys.js';
import { createMetrics, startMetricsServer } from './metrics.js';
import { sweepIdempotencyKeys } from './idempotency.js';
import { startReminderLoop } from './reminders.js';
import { startDeliveryLoop } from './webhooks.js';

async function serve(): Promise<void> {
  const config = loadConfig();
  const db = createPool(config.DATABASE_URL);
  if (config.AUTO_MIGRATE) await migrate(db, { aviso: (m) => console.warn(m) });
  if (config.DEV_SEED) {
    const criado = await seedDevClient(db);
    console.log(`chave dev ${criado ? 'criada' : 'já existe'}: ${DEV_KEY} (cliente "Matheus"; só desenvolvimento)`);
  }
  const metrics = createMetrics({ db, defaults: true });
  const app = await buildApp({ config, db, metrics }, { logger: true });
  const pararEntregas = startDeliveryLoop({ db, config, metrics, log: app.log }, config.WEBHOOKS_POLL_MS, (m, e) =>
    app.log.error({ err: e }, m),
  );
  const pararLembretes = startReminderLoop(db, config.REMINDERS_POLL_MS, (m, e) => app.log.error({ err: e }, m), {
    metrics,
    log: app.log,
  });
  const servidorDeMetricas = config.METRICS_ADDR ? await startMetricsServer(metrics.registry, config.METRICS_ADDR) : null;
  if (servidorDeMetricas) app.log.info({ port: servidorDeMetricas.port }, 'métricas Prometheus em /metrics (listener separado)');
  const varrer = () =>
    sweepIdempotencyKeys(db, config.IDEMPOTENCY_TTL_HOURS).catch((e) => app.log.error({ err: e }, 'falha ao varrer Idempotency-Key'));
  const varredura = setInterval(varrer, config.IDEMPOTENCY_SWEEP_MS);
  void varrer();
  const encerrar = async () => {
    clearInterval(varredura);
    await app.close();
    await servidorDeMetricas?.close();
    await pararLembretes();
    await pararEntregas();
    await db.end();
    process.exit(0);
  };
  process.once('SIGTERM', encerrar);
  process.once('SIGINT', encerrar);
  await app.listen({ port: config.PORT, host: config.HOST });
}

async function principal(argv: string[]): Promise<void> {
  const [comando = 'serve', ...resto] = argv;
  switch (comando) {
    case 'serve':
      return serve();
    case 'migrate': {
      const db = createPool(loadConfig().DATABASE_URL);
      const novas = await migrate(db, { aviso: (m) => console.warn(m) });
      console.log(novas.length ? `aplicadas: ${novas.join(', ')}` : 'nada a aplicar');
      await db.end();
      return;
    }
    case 'create-client': {
      const { values } = parseArgs({
        args: resto,
        options: { name: { type: 'string' }, scopes: { type: 'string', default: 'resources:read,resources:write,bookings:read,bookings:write' } },
      });
      const db = createPool(loadConfig().DATABASE_URL);
      const { client, key } = await createClient(db, values.name ?? '', parseScopes(values.scopes));
      console.error(`cliente ${client.name} (${client.id}) criado com escopos ${client.scopes.join(', ')}. Guarde a chave: ela não é exibida de novo.`);
      console.log(key);
      await db.end();
      return;
    }
    case 'healthcheck': {
      const porta = process.env['PORT'] ?? '8110';
      const resposta = await fetch(`http://127.0.0.1:${porta}/health`, { signal: AbortSignal.timeout(2500) });
      process.exit(resposta.ok ? 0 : 1);
    }
    default:
      throw new Error(`comando desconhecido: ${comando} (use serve, migrate, create-client ou healthcheck)`);
  }
}

principal(process.argv.slice(2)).catch((erro: unknown) => {
  console.error(`erro: ${erro instanceof Error ? erro.message : String(erro)}`);
  process.exit(1);
});
