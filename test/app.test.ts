import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type { Db } from '../src/db.js';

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
