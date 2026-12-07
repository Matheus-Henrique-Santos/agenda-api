import { z } from 'zod';

const booleano = z
  .enum(['true', 'false', '1', '0', ''])
  .default('false')
  .transform((v) => v === 'true' || v === '1');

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
  return config;
}
