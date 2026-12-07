import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createClient, seedDevClient } from '../src/clients.js';
import { loadConfig } from '../src/config.js';
import { createPool, migrate, type Db } from '../src/db.js';
import { DEV_KEY } from '../src/keys.js';

let pg: StartedPostgreSqlContainer;
let db: Db;
let app: FastifyInstance;
let chaveA: string;
let chaveB: string;
let soLeitura: string;

const auth = (chave: string, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${chave}`, ...extra });

function criarRecurso(chave: string, corpo: Record<string, unknown>, idempotencyKey?: string) {
  return app.inject({
    method: 'POST',
    url: '/v1/resources',
    headers: auth(chave, idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
    payload: corpo,
  });
}

beforeAll(async () => {
  pg = await new PostgreSqlContainer('postgres:17-alpine').start();
  db = createPool(pg.getConnectionUri());
  await migrate(db);
  app = await buildApp({ config: loadConfig({ DATABASE_URL: pg.getConnectionUri(), APP_ENV: 'test' }), db });
  chaveA = (await createClient(db, 'Torque', ['resources:read', 'resources:write'])).key;
  chaveB = (await createClient(db, 'ZenFisio', ['resources:read', 'resources:write'])).key;
  soLeitura = (await createClient(db, 'Painel', ['resources:read'])).key;
});

afterAll(async () => {
  await app?.close();
  await db?.end();
  await pg?.stop();
});

describe('migrations e chave dev', () => {
  it('migrate é idempotente e o seed dev cria o cliente Matheus uma vez só', async () => {
    expect(await migrate(db)).toEqual([]);
    expect(await seedDevClient(db)).toBe(true);
    expect(await seedDevClient(db)).toBe(false);
    const { rows } = await db.query("SELECT count(*)::int AS n FROM api_clients WHERE name = 'Matheus'");
    expect(rows[0].n).toBe(1);
    const me = await app.inject({ method: 'GET', url: '/v1/me', headers: auth(DEV_KEY) });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ name: 'Matheus', scopes: expect.arrayContaining(['admin', 'resources:write']) });
  });

  it('chave desativada → 401; escopo faltando → 403 com requiredScope', async () => {
    const { client, key } = await createClient(db, 'Antigo', ['resources:read']);
    await db.query('UPDATE api_clients SET active = false WHERE id = $1', [client.id]);
    expect((await app.inject({ method: 'GET', url: '/v1/me', headers: auth(key) })).statusCode).toBe(401);
    const r = await criarRecurso(soLeitura, { name: 'Sala 1' });
    expect(r.statusCode).toBe(403);
    expect(r.json()).toMatchObject({ code: 'forbidden', requiredScope: 'resources:write', error: { code: 'forbidden' } });
  });
});

describe('recursos', () => {
  it('cria com padrões (capacity 1, fuso de SP) e Location', async () => {
    const r = await criarRecurso(chaveA, { name: 'Box 1', external_ref: 'torque:workshop:1:bay:1' });
    expect(r.statusCode).toBe(201);
    const recurso = r.json();
    expect(recurso).toMatchObject({ name: 'Box 1', external_ref: 'torque:workshop:1:bay:1', capacity: 1, timezone: 'America/Sao_Paulo', active: true });
    expect(r.headers['location']).toBe(`/v1/resources/${recurso.id}`);
    const lido = await app.inject({ method: 'GET', url: `/v1/resources/${recurso.id}`, headers: auth(chaveA) });
    expect(lido.json()).toEqual(recurso);
  });

  it('Idempotency-Key: mesmo pedido → mesmo recurso (200 + Idempotent-Replayed); outro corpo → 422', async () => {
    const corpo = { name: 'Dra. Ana', external_ref: 'zenfisio:clinic:1:professional:7' };
    const primeiro = await criarRecurso(chaveB, corpo, 'zenfisio:professional:7');
    expect(primeiro.statusCode).toBe(201);
    const repetido = await criarRecurso(chaveB, { external_ref: corpo.external_ref, name: corpo.name }, 'zenfisio:professional:7');
    expect(repetido.statusCode).toBe(200);
    expect(repetido.headers['idempotent-replayed']).toBe('true');
    expect(repetido.json().id).toBe(primeiro.json().id);
    const outro = await criarRecurso(chaveB, { name: 'Dr. Beto' }, 'zenfisio:professional:7');
    expect(outro.statusCode).toBe(422);
    expect(outro.json().code).toBe('idempotency_key_reused');
    // A mesma chave em outro cliente é outra chave.
    const outroCliente = await criarRecurso(chaveA, { name: 'Box 9' }, 'zenfisio:professional:7');
    expect(outroCliente.statusCode).toBe(201);
  });

  it('10 pedidos simultâneos com a mesma chave criam um recurso só', async () => {
    const respostas = await Promise.all(
      Array.from({ length: 10 }, () => criarRecurso(chaveA, { name: 'Box 2', external_ref: 'torque:workshop:1:bay:2' }, 'torque-1-bay-2')),
    );
    expect(respostas.map((r) => r.statusCode).sort()).toEqual([200, 200, 200, 200, 200, 200, 200, 200, 200, 201]);
    expect(new Set(respostas.map((r) => r.json().id)).size).toBe(1);
    const { rows } = await db.query("SELECT count(*)::int AS n FROM resources WHERE external_ref = 'torque:workshop:1:bay:2'");
    expect(rows[0].n).toBe(1);
  });

  it('external_ref repetido no mesmo cliente → 409 com o id existente; busca por external_ref', async () => {
    const existente = (await criarRecurso(chaveA, { name: 'Box 3', external_ref: 'torque:workshop:1:bay:3' })).json();
    const r = await criarRecurso(chaveA, { name: 'Outro', external_ref: 'torque:workshop:1:bay:3' });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toMatchObject({ code: 'external_ref_taken', resource_id: existente.id });
    // Em outro cliente o mesmo external_ref é livre.
    expect((await criarRecurso(chaveB, { name: 'Box 3', external_ref: 'torque:workshop:1:bay:3' })).statusCode).toBe(201);
    const busca = await app.inject({ method: 'GET', url: '/v1/resources?external_ref=torque:workshop:1:bay:3', headers: auth(chaveA) });
    expect(busca.json().data.map((x: { id: string }) => x.id)).toEqual([existente.id]);
  });

  it('valida nome, capacidade e fuso (400 com campo) e paginação por cursor sem repetir', async () => {
    for (const corpo of [{ name: '' }, { name: 'X', capacity: 0 }, { name: 'X', timezone: '-03:00' }, { name: 'X', extra: 1 }]) {
      const r = await criarRecurso(chaveA, corpo);
      expect(r.statusCode).toBe(400);
      expect(r.json().code).toBe('invalid_request');
    }
    const { key } = await createClient(db, 'Paginação', ['resources:read', 'resources:write']);
    for (let i = 0; i < 5; i++) await criarRecurso(key, { name: `Sala ${i}`, timezone: 'America/Manaus', capacity: 2 });
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const r: Awaited<ReturnType<typeof app.inject>> = await app.inject({ method: 'GET', url: `/v1/resources?limit=2${cursor ? `&cursor=${cursor}` : ''}`, headers: auth(key) });
      expect(r.statusCode).toBe(200);
      ids.push(...r.json().data.map((x: { id: string }) => x.id));
      cursor = r.json().next_cursor;
    } while (cursor);
    expect(ids).toHaveLength(5);
    expect(new Set(ids).size).toBe(5);
    expect((await app.inject({ method: 'GET', url: '/v1/resources?cursor=lixo', headers: auth(key) })).json().code).toBe('invalid_cursor');
  });

  it('PATCH altera só o informado; DELETE desativa; filtro active', async () => {
    const { id } = (await criarRecurso(chaveA, { name: 'Elevador', capacity: 1 })).json();
    const p = await app.inject({ method: 'PATCH', url: `/v1/resources/${id}`, headers: auth(chaveA), payload: { capacity: 3, timezone: 'America/Manaus' } });
    expect(p.statusCode).toBe(200);
    expect(p.json()).toMatchObject({ name: 'Elevador', capacity: 3, timezone: 'America/Manaus' });
    expect((await app.inject({ method: 'PATCH', url: `/v1/resources/${id}`, headers: auth(chaveA), payload: {} })).statusCode).toBe(400);
    expect((await app.inject({ method: 'DELETE', url: `/v1/resources/${id}`, headers: auth(chaveA) })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: `/v1/resources/${id}`, headers: auth(chaveA) })).json().active).toBe(false);
    const inativos = await app.inject({ method: 'GET', url: '/v1/resources?active=false', headers: auth(chaveA) });
    expect(inativos.json().data.map((x: { id: string }) => x.id)).toContain(id);
  });

  it('recurso de outro cliente (ou id que não é UUID) → 404 em todas as rotas', async () => {
    const { id } = (await criarRecurso(chaveA, { name: 'Box privado' })).json();
    const rotas: Array<{ method: 'GET' | 'PATCH' | 'DELETE' | 'PUT' | 'POST'; url: string; payload?: Record<string, unknown> }> = [
      { method: 'GET', url: `/v1/resources/${id}` },
      { method: 'PATCH', url: `/v1/resources/${id}`, payload: { name: 'Meu agora' } },
      { method: 'DELETE', url: `/v1/resources/${id}` },
      { method: 'GET', url: `/v1/resources/${id}/hours` },
      { method: 'PUT', url: `/v1/resources/${id}/hours`, payload: { hours: [] } },
      { method: 'GET', url: `/v1/resources/${id}/exceptions` },
      { method: 'POST', url: `/v1/resources/${id}/exceptions`, payload: { date: '2026-12-24', closed: true } },
    ];
    for (const rota of rotas) {
      const r = await app.inject({ ...rota, headers: auth(chaveB) });
      expect(r.statusCode, `${rota.method} ${rota.url}`).toBe(404);
      expect(r.json().code).toBe('resource_not_found');
    }
    expect((await app.inject({ method: 'GET', url: '/v1/resources/nao-e-uuid', headers: auth(chaveA) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: `/v1/resources/${id}`, headers: auth(chaveA) })).json().name).toBe('Box privado');
  });
});

describe('expediente e exceções', () => {
  it('PUT substitui o expediente (vários intervalos por dia), devolve ordenado; encostar vale', async () => {
    const { id } = (await criarRecurso(chaveA, { name: 'Box 4' })).json();
    const hours = [
      { weekday: 1, start: '13:00', end: '18:00' },
      { weekday: 1, start: '08:00', end: '12:00' },
      { weekday: 6, start: '08:00', end: '12:00' },
      { weekday: 6, start: '12:00', end: '13:00' },
    ];
    const r = await app.inject({ method: 'PUT', url: `/v1/resources/${id}/hours`, headers: auth(chaveA), payload: { hours } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({
      resource_id: id,
      timezone: 'America/Sao_Paulo',
      hours: [
        { weekday: 1, start: '08:00', end: '12:00' },
        { weekday: 1, start: '13:00', end: '18:00' },
        { weekday: 6, start: '08:00', end: '12:00' },
        { weekday: 6, start: '12:00', end: '13:00' },
      ],
    });
    const trocado = await app.inject({ method: 'PUT', url: `/v1/resources/${id}/hours`, headers: auth(chaveA), payload: { hours: [{ weekday: 2, start: '00:00', end: '24:00' }] } });
    expect(trocado.json().hours).toEqual([{ weekday: 2, start: '00:00', end: '24:00' }]);
  });

  it('intervalos sobrepostos ou invertidos → 422 e o expediente anterior fica intacto', async () => {
    const { id } = (await criarRecurso(chaveA, { name: 'Box 5' })).json();
    await app.inject({ method: 'PUT', url: `/v1/resources/${id}/hours`, headers: auth(chaveA), payload: { hours: [{ weekday: 3, start: '09:00', end: '17:00' }] } });
    const sobreposto = await app.inject({
      method: 'PUT',
      url: `/v1/resources/${id}/hours`,
      headers: auth(chaveA),
      payload: { hours: [{ weekday: 1, start: '08:00', end: '12:00' }, { weekday: 1, start: '11:30', end: '14:00' }] },
    });
    expect(sobreposto.statusCode).toBe(422);
    expect(sobreposto.json()).toMatchObject({ code: 'overlapping_intervals', intervals: [{ start: '08:00', end: '12:00' }, { start: '11:30', end: '14:00' }] });
    const invertido = await app.inject({ method: 'PUT', url: `/v1/resources/${id}/hours`, headers: auth(chaveA), payload: { hours: [{ weekday: 1, start: '18:00', end: '08:00' }] } });
    expect(invertido.json().code).toBe('invalid_interval');
    const formato = await app.inject({ method: 'PUT', url: `/v1/resources/${id}/hours`, headers: auth(chaveA), payload: { hours: [{ weekday: 7, start: '8h', end: '12:00' }] } });
    expect(formato.statusCode).toBe(400);
    const atual = await app.inject({ method: 'GET', url: `/v1/resources/${id}/hours`, headers: auth(chaveA) });
    expect(atual.json().hours).toEqual([{ weekday: 3, start: '09:00', end: '17:00' }]);
  });

  it('exceção: dia fechado ou horário especial; uma por data; listar por período e apagar', async () => {
    const { id } = (await criarRecurso(chaveA, { name: 'Box 6' })).json();
    const url = `/v1/resources/${id}/exceptions`;
    const fechado = await app.inject({ method: 'POST', url, headers: auth(chaveA), payload: { date: '2026-12-24', closed: true, reason: 'Véspera de Natal' } });
    expect(fechado.statusCode).toBe(201);
    expect(fechado.json()).toMatchObject({ date: '2026-12-24', closed: true, intervals: [], reason: 'Véspera de Natal' });
    const especial = await app.inject({
      method: 'POST',
      url,
      headers: auth(chaveA),
      payload: { date: '2026-12-31', intervals: [{ start: '13:00', end: '15:00' }, { start: '08:00', end: '12:00' }] },
    });
    expect(especial.statusCode).toBe(201);
    expect(especial.json().intervals).toEqual([{ start: '08:00', end: '12:00' }, { start: '13:00', end: '15:00' }]);

    expect((await app.inject({ method: 'POST', url, headers: auth(chaveA), payload: { date: '2026-12-24', closed: true } })).json().code).toBe('exception_exists');
    for (const payload of [{ date: '2027-01-02' }, { date: '2027-01-02', closed: true, intervals: [{ start: '08:00', end: '09:00' }] }]) {
      const r = await app.inject({ method: 'POST', url, headers: auth(chaveA), payload });
      expect(r.statusCode).toBe(422);
      expect(r.json().code).toBe('invalid_exception');
    }
    const sobreposta = await app.inject({ method: 'POST', url, headers: auth(chaveA), payload: { date: '2027-01-03', intervals: [{ start: '08:00', end: '10:00' }, { start: '09:00', end: '11:00' }] } });
    expect(sobreposta.json().code).toBe('overlapping_intervals');
    expect((await app.inject({ method: 'POST', url, headers: auth(chaveA), payload: { date: '2027-02-30', closed: true } })).statusCode).toBe(400);

    const dezembro = await app.inject({ method: 'GET', url: `${url}?from=2026-12-01&to=2026-12-30`, headers: auth(chaveA) });
    expect(dezembro.json().data.map((e: { date: string }) => e.date)).toEqual(['2026-12-24']);

    const apagar = await app.inject({ method: 'DELETE', url: `${url}/${fechado.json().id}`, headers: auth(chaveA) });
    expect(apagar.statusCode).toBe(204);
    expect((await app.inject({ method: 'DELETE', url: `${url}/${fechado.json().id}`, headers: auth(chaveA) })).statusCode).toBe(404);
    // A exceção de outro recurso não é apagada por esta rota.
    const { id: outro } = (await criarRecurso(chaveA, { name: 'Box 7' })).json();
    const doOutro = (await app.inject({ method: 'POST', url: `/v1/resources/${outro}/exceptions`, headers: auth(chaveA), payload: { date: '2026-12-25', closed: true } })).json();
    expect((await app.inject({ method: 'DELETE', url: `${url}/${doOutro.id}`, headers: auth(chaveA) })).statusCode).toBe(404);
  });
});
