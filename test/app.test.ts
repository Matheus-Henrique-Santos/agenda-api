import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type { Db } from '../src/db.js';
import { DEV_KEY } from '../src/keys.js';

const config = loadConfig({ DATABASE_URL: 'postgres://x' });

function montar(bancoNoAr: boolean) {
  const db = {
    query: async () => {
      if (!bancoNoAr) throw new Error('ECONNREFUSED');
      return { rows: [] };
    },
  } as unknown as Db;
  return buildApp({ config, db });
}

describe('app sem banco real', () => {
  it('health 200 com banco no ar e 503 sem', async () => {
    expect((await (await montar(true)).inject({ method: 'GET', url: '/health' })).json()).toEqual({ status: 'ok', database: 'up' });
    const r = await (await montar(false)).inject({ method: 'GET', url: '/health' });
    expect(r.statusCode).toBe(503);
    expect(r.json()).toEqual({ status: 'degraded', database: 'down' });
  });

  it('sem chave ou com formato inválido → 401 problem+json com error.code', async () => {
    const app = await montar(false);
    for (const authorization of [undefined, 'Bearer xyz', 'Basic ag_live_abcdefghijkl']) {
      const r = await app.inject({ method: 'GET', url: '/v1/resources', headers: authorization ? { authorization } : {} });
      expect(r.statusCode).toBe(401);
      expect(r.headers['content-type']).toContain('application/problem+json');
      expect(r.json()).toMatchObject({ code: 'unauthorized', error: { code: 'unauthorized' } });
    }
  });

  it('chave desconhecida → 401; banco fora → 500 sem vazar detalhe; rota inexistente → 404', async () => {
    const r = await (await montar(true)).inject({ method: 'GET', url: '/v1/me', headers: { authorization: 'Bearer ag_live_abcdefghijkl' } });
    expect(r.statusCode).toBe(401);
    const e = await (await montar(false)).inject({ method: 'GET', url: '/v1/me', headers: { authorization: 'Bearer ag_live_abcdefghijkl' } });
    expect(e.statusCode).toBe(500);
    expect(e.json()).toMatchObject({ code: 'internal_error' });
    expect(e.body).not.toContain('ECONNREFUSED');
    const n = await (await montar(true)).inject({ method: 'GET', url: '/v2/nada' });
    expect(n.statusCode).toBe(404);
    expect(n.json()).toMatchObject({ code: 'not_found', error: { code: 'not_found' } });
  });
});

describe('chave dev em production', () => {
  const cliente = { id: '9b2f6a1e-3c4d-4e5f-8a9b-0c1d2e3f4a5b', name: 'Matheus', scopes: ['admin'], active: true };
  const comBanco = (appEnv: 'production' | 'local') =>
    buildApp({ config: loadConfig({ DATABASE_URL: 'postgres://x', APP_ENV: appEnv }), db: { query: async () => ({ rows: [cliente] }) } as unknown as Db });

  it('ag_dev_ existe no banco mas não autentica em production; outras chaves seguem valendo', async () => {
    const prod = await comBanco('production');
    const r = await prod.inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${DEV_KEY}` } });
    expect(r.statusCode).toBe(401);
    expect(r.json()).toMatchObject({ code: 'unauthorized' });
    expect((await prod.inject({ method: 'GET', url: '/v1/me', headers: { authorization: 'Bearer ag_live_abcdefghijkl' } })).statusCode).toBe(200);
    expect((await (await comBanco('local')).inject({ method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${DEV_KEY}` } })).statusCode).toBe(200);
  });
});

describe('OpenAPI', () => {
  it('GET /openapi.json descreve as rotas, a chave Bearer e os erros problem+json; /docs serve o Swagger UI', async () => {
    const app = await montar(true);
    const r = await app.inject({ method: 'GET', url: '/openapi.json' });
    expect(r.statusCode).toBe(200);
    const spec = r.json() as {
      openapi: string;
      components: { securitySchemes: Record<string, { scheme: string }> };
      paths: Record<string, Record<string, { responses: Record<string, unknown>; parameters?: Array<{ name: string; in: string }>; security?: unknown[] }>>;
    };
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.components.securitySchemes['chave']?.scheme).toBe('bearer');
    for (const rota of [
      '/v1/resources',
      '/v1/resources/{id}',
      '/v1/resources/{id}/hours',
      '/v1/resources/{id}/exceptions',
      '/v1/holidays',
      '/v1/availability',
      '/v1/bookings',
      '/v1/bookings/{id}',
      '/v1/bookings/{id}/cancel',
      '/v1/webhooks',
      '/v1/webhooks/{id}/deliveries',
    ]) {
      expect(spec.paths, rota).toHaveProperty([rota]);
    }
    const reservar = spec.paths['/v1/bookings']!['post']!;
    expect(Object.keys(reservar.responses)).toEqual(expect.arrayContaining(['200', '201', '409', '422']));
    expect(reservar.parameters?.some((p) => p.in === 'header' && p.name === 'idempotency-key')).toBe(true);
    expect(Object.keys(spec.paths['/v1/webhooks/{id}']!['delete']!.responses)).toContain('204');
    expect(spec.paths['/health']!['get']!.security).toEqual([]);
    expect(spec.paths).not.toHaveProperty(['/openapi.json']);

    // Toda operação /v1 documenta o corpo de sucesso (204 não tem corpo).
    const semSchema: string[] = [];
    for (const [caminho, operacoes] of Object.entries(spec.paths)) {
      if (!caminho.startsWith('/v1/')) continue;
      for (const [metodo, op] of Object.entries(operacoes)) {
        const sucessos = Object.entries(op.responses).filter(([status]) => status.startsWith('2'));
        if (sucessos.length === 0) semSchema.push(`${metodo} ${caminho}: sem 2xx`);
        for (const [status, resposta] of sucessos) {
          const conteudo = (resposta as { content?: Record<string, { schema?: unknown }> }).content;
          if (status !== '204' && !conteudo?.['application/json']?.schema) semSchema.push(`${metodo} ${caminho} ${status}`);
        }
      }
    }
    expect(semSchema).toEqual([]);
    const reserva = (reservar.responses['201'] as { content: Record<string, { schema: { properties: Record<string, unknown> } }> }).content['application/json']!.schema;
    expect(Object.keys(reserva.properties)).toEqual(expect.arrayContaining(['id', 'resource_id', 'starts_at', 'ends_at', 'status']));

    const docs = await app.inject({ method: 'GET', url: '/docs/' });
    expect(docs.statusCode).toBe(200);
    expect(docs.headers['content-type']).toContain('text/html');
  });
});
