import { z } from 'zod';
import { parseMetricsAddr } from './metrics.js';

const booleano = z
  .enum(['true', 'false', '1', '0', ''])
  .default('false')
  .transform((v) => v === 'true' || v === '1');

// Variável vazia (ex.: `CALENDARIO_API_URL: ${CALENDARIO_API_URL:-}` no compose) conta como ausente.
const opcional = <T extends z.ZodType>(tipo: T) => z.preprocess((v) => (v === '' ? undefined : v), tipo.optional());

const esquema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(8110),
  HOST: z.string().default('0.0.0.0'),
  APP_ENV: z.enum(['local', 'test', 'production']).default('production'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL é obrigatória'),
  AUTO_MIGRATE: booleano,
  DEV_SEED: booleano,
  // Destino de webhook em rede privada: padrão liberado fora de production (receptor local) e bloqueado nela.
  WEBHOOKS_ALLOW_PRIVATE: z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true' || v === '1')),
  WEBHOOKS_POLL_MS: z.coerce.number().int().min(100).max(60_000).default(1000),
  REMINDERS_POLL_MS: z.coerce.number().int().min(1000).max(600_000).default(30_000),
  // Idempotency-Key vale por IDEMPOTENCY_TTL_HOURS; a varredura apaga as vencidas a cada IDEMPOTENCY_SWEEP_MS.
  IDEMPOTENCY_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(24),
  IDEMPOTENCY_SWEEP_MS: z.coerce.number().int().min(60_000).max(86_400_000).default(3_600_000),
  // Feriados por recurso (holiday_calendar) vindos do calendario-api; none = só os feriados embutidos.
  HOLIDAY_DRIVER: z.enum(['none', 'calendario-api']).default('none'),
  CALENDARIO_API_URL: opcional(z.url({ protocol: /^https?$/ })),
  CALENDARIO_API_KEY: opcional(z.string().min(1)),
  CALENDARIO_API_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(2000),
  CALENDARIO_API_CACHE_SECONDS: z.coerce.number().int().min(0).max(86_400).default(300),
  // GET /metrics (Prometheus) num listener à parte, ex.: ":9464". Vazio = desligado.
  METRICS_ADDR: opcional(
    z.string().refine((v) => {
      try {
        parseMetricsAddr(v);
        return true;
      } catch {
        return false;
      }
    }, 'use [host]:porta, ex.: :9464 ou 127.0.0.1:9464'),
  ),
});

export type Config = z.infer<typeof esquema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const resultado = esquema.safeParse(env);
  if (!resultado.success) {
    const detalhes = resultado.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`configuração inválida: ${detalhes}`);
  }
  const config = resultado.data;
  if (config.DEV_SEED && config.APP_ENV === 'production') {
    throw new Error('DEV_SEED=true é recusado com APP_ENV=production (a chave dev é pública)');
  }
  if (config.HOLIDAY_DRIVER === 'calendario-api' && (!config.CALENDARIO_API_URL || !config.CALENDARIO_API_KEY)) {
    throw new Error('HOLIDAY_DRIVER=calendario-api exige CALENDARIO_API_URL e CALENDARIO_API_KEY');
  }
  return config;
}
