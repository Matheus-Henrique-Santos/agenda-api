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
