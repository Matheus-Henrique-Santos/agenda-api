import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { FastifyInstance } from 'fastify';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createClient, seedDevClient } from '../src/clients.js';
import { loadConfig } from '../src/config.js';
import { createPool, lockHolidays, migrate, type Db } from '../src/db.js';
import { DEV_KEY } from '../src/keys.js';
import { deliverDue, MAX_IN_FLIGHT_PER_WEBHOOK, sign, startDeliveryLoop } from '../src/webhooks.js';
import { emitDueReminders } from '../src/reminders.js';
import { sweepIdempotencyKeys } from '../src/idempotency.js';
import { vigiarContrato } from './contract.js';
import { HolidayProviderError, type HolidayProvider, type RemoteHoliday } from '../src/holiday-provider.js';

let pg: StartedPostgreSqlContainer;
let db: Db;
let app: FastifyInstance;
let chaveA: string;
let chaveB: string;
let soLeitura: string;
/** Data que a disponibilidade enxerga como agora; null = relógio do sistema. */
let relogio: Date | null = null;
let contrato: Awaited<ReturnType<typeof vigiarContrato>>;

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
  app = await buildApp({ config: loadConfig({ DATABASE_URL: pg.getConnectionUri(), APP_ENV: 'test' }), db, now: () => relogio ?? new Date() });
  await app.ready();
  contrato = await vigiarContrato(app);
  chaveA = (await createClient(db, 'Torque', ['resources:read', 'resources:write'])).key;
  chaveB = (await createClient(db, 'controlador_agendas', ['resources:read', 'resources:write'])).key;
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
    const corpo = { name: 'Dra. Ana', external_ref: 'controlador_agendas:clinic:1:professional:7' };
    const primeiro = await criarRecurso(chaveB, corpo, 'controlador_agendas:professional:7');
    expect(primeiro.statusCode).toBe(201);
    const repetido = await criarRecurso(chaveB, { external_ref: corpo.external_ref, name: corpo.name }, 'controlador_agendas:professional:7');
    expect(repetido.statusCode).toBe(200);
    expect(repetido.headers['idempotent-replayed']).toBe('true');
    expect(repetido.json().id).toBe(primeiro.json().id);
    const outro = await criarRecurso(chaveB, { name: 'Dr. Beto' }, 'controlador_agendas:professional:7');
    expect(outro.statusCode).toBe(422);
    expect(outro.json().code).toBe('idempotency_key_reused');
    // A mesma chave em outro cliente é outra chave.
    const outroCliente = await criarRecurso(chaveA, { name: 'Box 9' }, 'controlador_agendas:professional:7');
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

  it('mudanças simultâneas não se desfazem: renomear não reativa nem apaga a nova capacidade', async () => {
    for (let i = 0; i < 15; i++) {
      const { id } = (await criarRecurso(chaveA, { name: 'Simultâneo' })).json();
      const url = `/v1/resources/${id}`;
      const respostas = await Promise.all([
        app.inject({ method: 'PATCH', url, headers: auth(chaveA), payload: { name: `Novo ${i}` } }),
        app.inject({ method: 'PATCH', url, headers: auth(chaveA), payload: { capacity: 3 } }),
        app.inject({ method: 'PATCH', url, headers: auth(chaveA), payload: { name: `Novo ${i}`, uf: 'SP' } }),
        app.inject({ method: 'DELETE', url, headers: auth(chaveA) }),
      ]);
      expect(respostas.map((r) => r.statusCode)).toEqual([200, 200, 200, 204]);
      const final = (await app.inject({ method: 'GET', url, headers: auth(chaveA) })).json();
      expect(final).toMatchObject({ name: `Novo ${i}`, capacity: 3, uf: 'SP', active: false });
    }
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
    for (const payload of [{ date: '2038-01-02' }, { date: '2038-01-02', closed: true, intervals: [{ start: '08:00', end: '09:00' }] }]) {
      const r = await app.inject({ method: 'POST', url, headers: auth(chaveA), payload });
      expect(r.statusCode).toBe(422);
      expect(r.json().code).toBe('invalid_exception');
    }
    const sobreposta = await app.inject({ method: 'POST', url, headers: auth(chaveA), payload: { date: '2038-01-03', intervals: [{ start: '08:00', end: '10:00' }, { start: '09:00', end: '11:00' }] } });
    expect(sobreposta.json().code).toBe('overlapping_intervals');
    expect((await app.inject({ method: 'POST', url, headers: auth(chaveA), payload: { date: '2038-02-30', closed: true } })).statusCode).toBe(400);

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

describe('feriados e disponibilidade', () => {
  const semana = { from: '2026-11-16T00:00:00-03:00', to: '2026-11-23T00:00:00-03:00' }; // seg 16 a dom 22/11/2026
  const disponivel = (chave: string, id: string, de = semana.from, ate = semana.to, duracao = 60) =>
    app.inject({
      method: 'GET',
      url: `/v1/availability?resource=${id}&from=${encodeURIComponent(de)}&to=${encodeURIComponent(ate)}&duration=${duracao}`,
      headers: auth(chave),
    });
  // As datas consultadas abaixo são de 2026: o relógio fica parado antes delas.
  beforeAll(() => {
    relogio = new Date('2026-01-01T00:00:00Z');
  });
  afterAll(() => {
    relogio = null;
  });
  const dias = (slots: Array<{ starts_at: string }>) => [...new Set(slots.map((s) => s.starts_at.slice(0, 10)))];

  async function recursoComExpediente(chave: string, corpo: Record<string, unknown>) {
    const { id } = (await criarRecurso(chave, corpo)).json();
    const hours = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, start: '09:00', end: '12:00' }));
    await app.inject({ method: 'PUT', url: `/v1/resources/${id}/hours`, headers: auth(chave), payload: { hours } });
    return id as string;
  }

  it('GET /v1/holidays: nacionais, facultativos, estaduais da UF e os do cliente (recorrentes projetados)', async () => {
    const { key } = await createClient(db, 'Feriados', ['resources:read', 'resources:write']);
    const municipal = await app.inject({ method: 'POST', url: '/v1/holidays', headers: auth(key), payload: { date: '2025-01-25', name: 'Aniversário de São Paulo', recurring: true } });
    expect(municipal.statusCode).toBe(201);
    expect(municipal.json()).toMatchObject({ date: '2025-01-25', type: 'client', recurring: true });
    await app.inject({ method: 'POST', url: '/v1/holidays', headers: auth(key), payload: { date: '2026-12-31', name: 'Recesso' } });
    expect((await app.inject({ method: 'POST', url: '/v1/holidays', headers: auth(key), payload: { date: '2026-12-31', name: 'De novo' } })).json().code).toBe('holiday_exists');

    const r = await app.inject({ method: 'GET', url: '/v1/holidays?year=2026&uf=sp', headers: auth(key) });
    expect(r.statusCode).toBe(200);
    const lista: Array<{ date: string; type: string; name: string }> = r.json().data;
    const tipo = (data: string) => lista.find((h) => h.date === data)?.type;
    expect(tipo('2026-04-03')).toBe('national');
    expect(tipo('2026-02-16')).toBe('optional');
    expect(tipo('2026-07-09')).toBe('state');
    expect(tipo('2026-01-25')).toBe('client');
    expect(tipo('2026-12-31')).toBe('client');
    expect(lista.map((h) => h.date)).toEqual([...lista.map((h) => h.date)].sort());
    // Sem UF: sem estaduais; outro cliente não vê os feriados deste.
    const semUf = (await app.inject({ method: 'GET', url: '/v1/holidays?year=2026', headers: auth(chaveA) })).json().data;
    expect(semUf.some((h: { type: string }) => h.type === 'state' || h.type === 'client')).toBe(false);
    expect((await app.inject({ method: 'GET', url: '/v1/holidays?year=2026&uf=XX', headers: auth(key) })).statusCode).toBe(400);
    expect((await app.inject({ method: 'DELETE', url: `/v1/holidays/${municipal.json().id}`, headers: auth(chaveA) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'DELETE', url: `/v1/holidays/${municipal.json().id}`, headers: auth(key) })).statusCode).toBe(204);
  });

  it('disponibilidade: feriado nacional fecha o dia (20/11), expediente e exceção valem; contrato {data:[{starts_at, ends_at}]}', async () => {
    const id = await recursoComExpediente(chaveA, { name: 'Box feriado' });
    await app.inject({ method: 'POST', url: `/v1/resources/${id}/exceptions`, headers: auth(chaveA), payload: { date: '2026-11-18', closed: true } });
    await app.inject({ method: 'POST', url: `/v1/resources/${id}/exceptions`, headers: auth(chaveA), payload: { date: '2026-11-19', intervals: [{ start: '14:00', end: '15:00' }] } });
    const r = await disponivel(chaveA, id);
    expect(r.statusCode).toBe(200);
    const slots = r.json().data;
    expect(dias(slots)).toEqual(['2026-11-16', '2026-11-17', '2026-11-19']);
    expect(slots[0]).toEqual({ starts_at: '2026-11-16T09:00:00-03:00', ends_at: '2026-11-16T10:00:00-03:00' });
    expect(slots.filter((s: { starts_at: string }) => s.starts_at.startsWith('2026-11-19')).map((s: { starts_at: string }) => s.starts_at.slice(11, 16))).toEqual(['14:00']);
  });

  it('horário que já passou não é oferecido; o primeiro da lista é reservável', async () => {
    const id = await recursoComExpediente(chaveA, { name: 'Box de hoje', slot_minutes: 30 });
    const segunda = [semana.from, '2026-11-17T00:00:00-03:00'] as const;
    relogio = new Date('2026-11-16T09:40:00-03:00');
    try {
      const hoje = (await disponivel(chaveA, id, ...segunda)).json().data;
      expect(hoje.map((s: { starts_at: string }) => s.starts_at.slice(11, 16))).toEqual(['10:00', '10:30', '11:00']);
      relogio = new Date('2026-11-17T09:00:00-03:00');
      expect((await disponivel(chaveA, id, ...segunda)).json().data).toEqual([]);
    } finally {
      relogio = new Date('2026-01-01T00:00:00Z');
    }
  });

  it('62 dias no fuso do recurso passam, mesmo com uma hora a mais do fim do horário de verão; 63 não', async () => {
    const id = await recursoComExpediente(chaveA, { name: 'Sala Nova York', timezone: 'America/New_York' });
    expect((await disponivel(chaveA, id, '2026-10-01T00:00:00-04:00', '2026-12-02T00:00:00-05:00')).statusCode).toBe(200);
    expect((await disponivel(chaveA, id, '2026-10-01T00:00:00-04:00', '2026-12-02T00:30:00-05:00')).json().code).toBe('invalid_range');
    // No começo do horário de verão, 62 × 24 h (conta em milissegundos) também passam.
    expect((await disponivel(chaveA, id, '2038-02-01T17:00:00Z', '2038-04-04T17:00:00Z')).statusCode).toBe(200);
  });

  it('UF do recurso fecha o feriado estadual; facultativo só fecha se o recurso pedir', async () => {
    const julho = { from: '2026-07-06T00:00:00-03:00', to: '2026-07-11T00:00:00-03:00' }; // seg 06 a sex 10/07
    const paulista = await recursoComExpediente(chaveA, { name: 'Sala SP', uf: 'SP' });
    const semUf = await recursoComExpediente(chaveA, { name: 'Sala sem UF' });
    expect(dias((await disponivel(chaveA, paulista, julho.from, julho.to)).json().data)).not.toContain('2026-07-09');
    expect(dias((await disponivel(chaveA, semUf, julho.from, julho.to)).json().data)).toContain('2026-07-09');

    const carnaval = { from: '2026-02-16T00:00:00-03:00', to: '2026-02-18T00:00:00-03:00' }; // seg e ter de Carnaval
    expect(dias((await disponivel(chaveA, semUf, carnaval.from, carnaval.to)).json().data)).toEqual(['2026-02-16', '2026-02-17']);
    await app.inject({ method: 'PATCH', url: `/v1/resources/${semUf}`, headers: auth(chaveA), payload: { closed_on_optional_holidays: true } });
    expect((await disponivel(chaveA, semUf, carnaval.from, carnaval.to)).json().data).toEqual([]);
  });

  it('feriado do cliente fecha os recursos dele; Manaus em -04:00; erros de faixa e isolamento', async () => {
    const { key } = await createClient(db, 'Clínica Norte', ['resources:read', 'resources:write']);
    const id = await recursoComExpediente(key, { name: 'Dra. Norte', timezone: 'America/Manaus', slot_minutes: 30 });
    await app.inject({ method: 'POST', url: '/v1/holidays', headers: auth(key), payload: { date: '2026-11-17', name: 'Recesso' } });
    const slots = (await disponivel(key, id)).json().data;
    expect(dias(slots)).toEqual(['2026-11-16', '2026-11-18', '2026-11-19']);
    expect(slots[0].starts_at).toBe('2026-11-16T09:00:00-04:00');
    expect(slots.filter((s: { starts_at: string }) => s.starts_at.startsWith('2026-11-16')).map((s: { starts_at: string }) => s.starts_at.slice(11, 16))).toEqual(['09:00', '09:30', '10:00', '10:30', '11:00']);

    expect((await disponivel(key, id, semana.to, semana.from)).json().code).toBe('invalid_range');
    expect((await disponivel(key, id, '2026-01-01T00:00:00-03:00', '2026-03-10T00:00:00-03:00')).json().code).toBe('invalid_range');
    expect((await disponivel(key, id, '2026-11-16', semana.to)).statusCode).toBe(400);
    expect((await disponivel(chaveA, id)).statusCode).toBe(404);
    await app.inject({ method: 'DELETE', url: `/v1/resources/${id}`, headers: auth(key) });
    expect((await disponivel(key, id)).json().data).toEqual([]);
  });
});

describe('reservas', () => {
  let chave: string;
  let outro: string;
  const reservar = (k: string, corpo: Record<string, unknown>, idempotencyKey?: string) =>
    app.inject({
      method: 'POST',
      url: '/v1/bookings',
      headers: auth(k, idempotencyKey ? { 'idempotency-key': idempotencyKey } : {}),
      payload: corpo,
    });
  const em = (hora: string, dia = '2038-05-24') => `${dia}T${hora}:00-03:00`; // seg 24/05/2038

  async function recurso(k: string, corpo: Record<string, unknown> = {}, expediente = true) {
    const { id } = (await criarRecurso(k, { name: 'Box', ...corpo })).json();
    if (expediente) {
      const hours = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, start: '08:00', end: '12:00' }));
      await app.inject({ method: 'PUT', url: `/v1/resources/${id}/hours`, headers: auth(k), payload: { hours } });
    }
    return id as string;
  }

  beforeAll(async () => {
    const escopos = ['resources:read', 'resources:write', 'bookings:read', 'bookings:write'] as const;
    chave = (await createClient(db, 'Oficina', [...escopos])).key;
    outro = (await createClient(db, 'Clínica', [...escopos])).key;
  });

  it('cria no fuso do recurso com Location; Idempotency-Key repete a mesma reserva; outro corpo → 422', async () => {
    const id = await recurso(chave);
    const corpo = {
      resource_id: id,
      starts_at: '2038-05-24T12:00:00Z', // 09:00 em SP
      ends_at: em('10:00'),
      external_ref: 'torque:workshop:1:bay:1',
      metadata: { service_order_id: 42 },
    };
    const r = await reservar(chave, corpo, 'torque-1-booking-1');
    expect(r.statusCode).toBe(201);
    const reserva = r.json();
    expect(reserva).toMatchObject({
      resource_id: id,
      starts_at: '2038-05-24T09:00:00-03:00',
      ends_at: '2038-05-24T10:00:00-03:00',
      status: 'confirmed',
      external_ref: 'torque:workshop:1:bay:1',
      metadata: { service_order_id: 42 },
      cancelled_at: null,
    });
    expect(r.headers['location']).toBe(`/v1/bookings/${reserva.id}`);
    expect((await app.inject({ method: 'GET', url: `/v1/bookings/${reserva.id}`, headers: auth(chave) })).json()).toEqual(reserva);

    const repetida = await reservar(chave, corpo, 'torque-1-booking-1');
    expect(repetida.statusCode).toBe(200);
    expect(repetida.headers['idempotent-replayed']).toBe('true');
    expect(repetida.json().id).toBe(reserva.id);
    const reusada = await reservar(chave, { ...corpo, starts_at: em('10:00'), ends_at: em('11:00') }, 'torque-1-booking-1');
    expect(reusada.statusCode).toBe(422);
    expect(reusada.json().code).toBe('idempotency_key_reused');
  });

  it('fora do expediente, atravessando o fim, em feriado ou dia fechado → 422 outside_hours; período inválido → 422', async () => {
    const id = await recurso(chave);
    await app.inject({ method: 'POST', url: `/v1/resources/${id}/exceptions`, headers: auth(chave), payload: { date: '2038-05-25', closed: true } });
    const casos = [
      [em('07:00'), em('08:00')],
      [em('11:30'), em('12:30')],
      [em('09:00', '2038-05-25'), em('10:00', '2038-05-25')], // exceção: fechado
      [em('09:00', '2038-05-27'), em('10:00', '2038-05-27')], // Corpus Christi é facultativo: abre
      [em('09:00', '2038-05-29'), em('10:00', '2038-05-29')], // sábado
    ];
    const codigos = [];
    for (const [starts_at, ends_at] of casos) codigos.push((await reservar(chave, { resource_id: id, starts_at, ends_at })).json().code ?? 'ok');
    expect(codigos).toEqual(['outside_hours', 'outside_hours', 'outside_hours', 'ok', 'outside_hours']);
    expect((await reservar(chave, { resource_id: id, starts_at: em('09:00', '2038-09-07'), ends_at: em('10:00', '2038-09-07') })).json().code).toBe('outside_hours');
    expect((await reservar(chave, { resource_id: id, starts_at: em('10:00'), ends_at: em('09:00') })).json().code).toBe('invalid_range');
    expect((await reservar(chave, { resource_id: id, starts_at: em('10:00'), ends_at: '2038-05-26T10:00:00-03:00' })).json().code).toBe('invalid_range');
    expect((await reservar(chave, { resource_id: id, starts_at: '2038-05-24 09:00', ends_at: em('10:00') })).statusCode).toBe(400);
  });

  it('horário que já passou → 422 booking_in_past (criar e mover); tolerância de 5 min', async () => {
    const id = await recurso(chave, {}, false);
    const daqui = (min: number) => new Date(Date.now() + min * 60_000).toISOString();
    const passado = await reservar(chave, { resource_id: id, starts_at: daqui(-60), ends_at: daqui(-30) });
    expect(passado.statusCode).toBe(422);
    expect(passado.json().code).toBe('booking_in_past');
    expect((await reservar(chave, { resource_id: id, starts_at: daqui(-2), ends_at: daqui(30) })).statusCode).toBe(201);

    const futura = (await reservar(chave, { resource_id: id, starts_at: daqui(120), ends_at: daqui(150) })).json();
    const mover = await app.inject({ method: 'PATCH', url: `/v1/bookings/${futura.id}`, headers: auth(chave), payload: { starts_at: daqui(-120), ends_at: daqui(-90) } });
    expect(mover.statusCode).toBe(422);
    expect(mover.json().code).toBe('booking_in_past');
    // só metadata não mexe no horário: segue valendo
    expect((await app.inject({ method: 'PATCH', url: `/v1/bookings/${futura.id}`, headers: auth(chave), payload: { metadata: { nota: 'ok' } } })).statusCode).toBe(200);
  });

  it('capacidade é relida depois da trava: aumento feito enquanto a reserva esperava vale', async () => {
    const id = await recurso(chave, { capacity: 1 });
    const corpo = { resource_id: id, starts_at: em('09:00', '2038-05-31'), ends_at: em('10:00', '2038-05-31') };
    expect((await reservar(chave, corpo)).statusCode).toBe(201);

    // Outra transação segura a trava do recurso (como uma reserva concorrente em andamento).
    const segurando = await db.connect();
    try {
      await segurando.query('BEGIN');
      await segurando.query("SELECT pg_advisory_xact_lock(hashtextextended('agenda:resource:' || $1, 0))", [id]);
      const pedido = reservar(chave, corpo);
      // espera o pedido ficar parado na trava
      for (let i = 0; i < 100; i++) {
        const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
        if (rows[0]!.n > 0) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      await db.query('UPDATE resources SET capacity = 2 WHERE id = $1', [id]);
      await segurando.query('COMMIT');
      expect((await pedido).statusCode).toBe(201);
    } finally {
      segurando.release();
    }
  });

  it('fechar o dia, trocar o expediente ou desativar espera a reserva em andamento; a reserva seguinte já respeita', async () => {
    const dia = '2038-06-07'; // segunda-feira
    const bloqueios: Array<{ nome: string; pedir: (id: string) => ReturnType<typeof criarRecurso>; codigo: string }> = [
      {
        nome: 'exceção',
        pedir: (id) => app.inject({ method: 'POST', url: `/v1/resources/${id}/exceptions`, headers: auth(chave), payload: { date: dia, closed: true } }),
        codigo: 'outside_hours',
      },
      {
        nome: 'expediente',
        pedir: (id) =>
          app.inject({ method: 'PUT', url: `/v1/resources/${id}/hours`, headers: auth(chave), payload: { hours: [{ weekday: 2, start: '08:00', end: '12:00' }] } }),
        codigo: 'outside_hours',
      },
      { nome: 'desativar', pedir: (id) => app.inject({ method: 'DELETE', url: `/v1/resources/${id}`, headers: auth(chave) }), codigo: 'resource_inactive' },
    ];
    for (const { nome, pedir, codigo } of bloqueios) {
      const id = await recurso(chave);
      const emAndamento = await db.connect();
      let respondeu = false;
      try {
        await emAndamento.query('BEGIN');
        await emAndamento.query("SELECT pg_advisory_xact_lock(hashtextextended('agenda:resource:' || $1, 0))", [id]);
        const bloqueio = pedir(id).then((r) => {
          respondeu = true;
          return r;
        });
        await new Promise((r) => setTimeout(r, 150));
        expect(respondeu, `${nome} deveria esperar a reserva em andamento`).toBe(false);
        await emAndamento.query('COMMIT');
        expect((await bloqueio).statusCode, nome).toBeLessThan(300);
      } finally {
        emAndamento.release();
      }
      const depois = await reservar(chave, { resource_id: id, starts_at: em('09:00', dia), ends_at: em('10:00', dia) });
      expect(depois.json().code, nome).toBe(codigo);
    }
  });

  it('feriado criado com uma reserva em andamento espera por ela; a seguinte já encontra o dia fechado', async () => {
    const dia = '2038-06-08';
    const { client, key } = await createClient(db, 'Feriado em corrida', ['resources:read', 'resources:write', 'bookings:read', 'bookings:write']);
    const id = await recurso(key);
    const emAndamento = await db.connect();
    let respondeu = false;
    try {
      // Como uma reserva que já leu os feriados e ainda não gravou.
      await emAndamento.query('BEGIN');
      await lockHolidays(emAndamento, client.id, 'ler');
      const feriado = app
        .inject({ method: 'POST', url: '/v1/holidays', headers: auth(key), payload: { date: dia, name: 'Aniversário da loja' } })
        .then((r) => {
          respondeu = true;
          return r;
        });
      await new Promise((r) => setTimeout(r, 150));
      expect(respondeu).toBe(false);
      // Outro cliente não espera por este.
      expect((await reservar(chave, { resource_id: await recurso(chave), starts_at: em('09:00', dia), ends_at: em('10:00', dia) })).statusCode).toBe(201);
      await emAndamento.query('COMMIT');
      expect((await feriado).statusCode).toBe(201);
    } finally {
      emAndamento.release();
    }
    expect((await reservar(key, { resource_id: id, starts_at: em('09:00', dia), ends_at: em('10:00', dia) })).json().code).toBe('outside_hours');
  });

  it('reserva segura a trava dos feriados do cliente até gravar', async () => {
    const { client, key } = await createClient(db, 'Trava de feriados', ['resources:read', 'resources:write', 'bookings:read', 'bookings:write']);
    const id = await recurso(key);
    const feriado = await db.connect();
    try {
      await feriado.query('BEGIN');
      await lockHolidays(feriado, client.id, 'mudar');
      let respondeu = false;
      const reserva = reservar(key, { resource_id: id, starts_at: em('09:00'), ends_at: em('10:00') }).then((r) => {
        respondeu = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 150));
      expect(respondeu).toBe(false);
      await feriado.query("INSERT INTO client_holidays (client_id, date, name) VALUES ($1, '2038-05-24', 'Inauguração')", [client.id]);
      await feriado.query('COMMIT');
      expect((await reserva).json().code).toBe('outside_hours');
    } finally {
      feriado.release();
    }
  });

  it('horário especial em feriado avisa que o dia continua fechado', async () => {
    const id = await recurso(chave);
    const criar = (recursoId: string, date: string) =>
      app.inject({ method: 'POST', url: `/v1/resources/${recursoId}/exceptions`, headers: auth(chave), payload: { date, intervals: [{ start: '09:00', end: '12:00' }] } });
    expect((await criar(id, '2038-09-07')).json().warning).toContain('2038-09-07 é feriado');
    expect((await criar(id, '2038-09-08')).json()).not.toHaveProperty('warning');
    const semExpediente = await recurso(chave, {}, false);
    expect((await criar(semExpediente, '2038-09-07')).json(), 'sem expediente, a exceção vale').not.toHaveProperty('warning');
  });

  it('recurso sem expediente (como o Torque cria) aceita qualquer horário; desativado → 422', async () => {
    const id = await recurso(chave, { external_ref: 'torque:workshop:9:bay:1' }, false);
    const r = await reservar(chave, { resource_id: id, starts_at: em('19:00', '2038-09-07'), ends_at: em('20:00', '2038-09-07') });
    expect(r.statusCode).toBe(201);
    await app.inject({ method: 'DELETE', url: `/v1/resources/${id}`, headers: auth(chave) });
    expect((await reservar(chave, { resource_id: id, starts_at: em('09:00'), ends_at: em('10:00') })).json().code).toBe('resource_inactive');
  });

  it('20 reservas simultâneas no mesmo horário: capacity 1 → 1 ok e 19 409; capacity 2 → exatamente 2', async () => {
    for (const capacity of [1, 2]) {
      const id = await recurso(chave, { capacity });
      const respostas = await Promise.all(
        Array.from({ length: 20 }, () => reservar(chave, { resource_id: id, starts_at: em('09:00'), ends_at: em('10:00') })),
      );
      const status = respostas.map((r) => r.statusCode);
      expect(status.filter((s) => s === 201)).toHaveLength(capacity);
      expect(status.filter((s) => s === 409)).toHaveLength(20 - capacity);
      expect(respostas.find((r) => r.statusCode === 409)!.json()).toMatchObject({ code: 'slot_unavailable', resource_id: id, error: { code: 'slot_unavailable' } });
      const { rows } = await db.query("SELECT count(*)::int AS n FROM bookings WHERE resource_id = $1 AND status = 'confirmed'", [id]);
      expect(rows[0].n).toBe(capacity);
    }
  });

  it('capacity 2: 09–10 e 10–11 não lotam 09–11 (encostar não é sobrepor)', async () => {
    const id = await recurso(chave, { capacity: 2 });
    expect((await reservar(chave, { resource_id: id, starts_at: em('09:00'), ends_at: em('10:00') })).statusCode).toBe(201);
    expect((await reservar(chave, { resource_id: id, starts_at: em('10:00'), ends_at: em('11:00') })).statusCode).toBe(201);
    expect((await reservar(chave, { resource_id: id, starts_at: em('09:00'), ends_at: em('11:00') })).statusCode).toBe(201);
    expect((await reservar(chave, { resource_id: id, starts_at: em('09:30'), ends_at: em('10:30') })).statusCode).toBe(409);
  });

  it('10 pedidos simultâneos com a mesma Idempotency-Key criam uma reserva só', async () => {
    const id = await recurso(chave);
    const corpo = { resource_id: id, starts_at: em('08:00'), ends_at: em('09:00') };
    const respostas = await Promise.all(Array.from({ length: 10 }, () => reservar(chave, corpo, 'mesma-chave-concorrente')));
    expect(new Set(respostas.map((r) => r.json().id)).size).toBe(1);
    expect(respostas.filter((r) => r.statusCode === 201)).toHaveLength(1);
    const { rows } = await db.query('SELECT count(*)::int AS n FROM bookings WHERE resource_id = $1', [id]);
    expect(rows[0].n).toBe(1);
  });

  it('mover: para horário ocupado → 409 sem perder a original; para livre ou outro recurso → 200; cancelada não move', async () => {
    const [box1, box2] = [await recurso(chave), await recurso(chave)];
    const a = (await reservar(chave, { resource_id: box1, starts_at: em('08:00'), ends_at: em('09:00') })).json();
    const b = (await reservar(chave, { resource_id: box1, starts_at: em('10:00'), ends_at: em('11:00') })).json();
    const mover = (id: string, corpo: Record<string, unknown>, k = chave) =>
      app.inject({ method: 'PATCH', url: `/v1/bookings/${id}`, headers: auth(k), payload: corpo });

    const conflito = await mover(a.id, { starts_at: em('10:30'), ends_at: em('11:30') });
    expect(conflito.statusCode).toBe(409);
    expect((await app.inject({ method: 'GET', url: `/v1/bookings/${a.id}`, headers: auth(chave) })).json()).toEqual(a);

    // Estender sobre o próprio horário não conflita com ela mesma; external_ref null limpa.
    const estendida = await mover(a.id, { ends_at: em('09:30'), external_ref: 'x' });
    expect(estendida.statusCode).toBe(200);
    expect(estendida.json()).toMatchObject({ starts_at: em('08:00'), ends_at: em('09:30'), external_ref: 'x' });
    expect((await mover(a.id, { external_ref: null })).json().external_ref).toBeNull();
    expect((await mover(a.id, { starts_at: em('11:00'), ends_at: em('12:30') })).json().code).toBe('outside_hours');

    const trocou = await mover(b.id, { resource_id: box2, starts_at: em('08:00'), ends_at: em('09:00') });
    expect(trocou.statusCode).toBe(200);
    expect(trocou.json()).toMatchObject({ resource_id: box2, starts_at: em('08:00') });
    // O horário que b ocupava no box1 ficou livre.
    expect((await reservar(chave, { resource_id: box1, starts_at: em('10:00'), ends_at: em('11:00') })).statusCode).toBe(201);

    expect((await mover(a.id, {})).statusCode).toBe(400);
    await app.inject({ method: 'POST', url: `/v1/bookings/${a.id}/cancel`, headers: auth(chave) });
    expect((await mover(a.id, { starts_at: em('08:00'), ends_at: em('08:30') })).json().code).toBe('booking_cancelled');
  });

  it('cancelar é idempotente (200 nas duas vezes, até com corpo JSON vazio) e libera a vaga na disponibilidade', async () => {
    const id = await recurso(chave);
    const reserva = (await reservar(chave, { resource_id: id, starts_at: em('08:00'), ends_at: em('09:00') })).json();
    const livres = async () =>
      (
        await app.inject({
          method: 'GET',
          url: `/v1/availability?resource=${id}&from=${encodeURIComponent(em('08:00'))}&to=${encodeURIComponent(em('12:00'))}&duration=60`,
          headers: auth(chave),
        })
      ).json().data.map((s: { starts_at: string }) => s.starts_at.slice(11, 16));
    expect(await livres()).not.toContain('08:00');
    expect(await livres()).not.toContain('08:45');
    expect(await livres()).toContain('09:00');

    const cancelar = () =>
      app.inject({ method: 'POST', url: `/v1/bookings/${reserva.id}/cancel`, headers: auth(chave, { 'content-type': 'application/json' }), payload: '' });
    const primeira = await cancelar();
    expect(primeira.statusCode).toBe(200);
    expect(primeira.json()).toMatchObject({ id: reserva.id, status: 'cancelled' });
    expect(primeira.json().cancelled_at).not.toBeNull();
    const segunda = await cancelar();
    expect(segunda.statusCode).toBe(200);
    expect(segunda.json()).toEqual(primeira.json());
    expect(await livres()).toContain('08:00');
  });

  it('lista por recurso, período, external_ref e status com cursor sem repetir', async () => {
    const id = await recurso(chave);
    const horas = ['08:00', '09:00', '10:00', '11:00'];
    const criadas = [];
    for (const [i, h] of horas.entries()) {
      const fim = `${String(Number(h.slice(0, 2)) + 1).padStart(2, '0')}:00`;
      criadas.push((await reservar(chave, { resource_id: id, starts_at: em(h), ends_at: em(fim), external_ref: `controlador_agendas:appointment:${i}` })).json());
    }
    await app.inject({ method: 'POST', url: `/v1/bookings/${criadas[3].id}/cancel`, headers: auth(chave) });
    const listar = async (query: string) => (await app.inject({ method: 'GET', url: `/v1/bookings?resource=${id}&${query}`, headers: auth(chave) })).json();

    const p1 = await listar('limit=2');
    expect(p1.data.map((b: { id: string }) => b.id)).toEqual([criadas[0].id, criadas[1].id]);
    const p2 = await listar(`limit=2&cursor=${p1.next_cursor}`);
    expect(p2.data.map((b: { id: string }) => b.id)).toEqual([criadas[2].id, criadas[3].id]);
    expect(p2.next_cursor).toBeNull();
    expect((await listar('status=confirmed')).data).toHaveLength(3);
    expect((await listar(`from=${encodeURIComponent(em('09:30'))}&to=${encodeURIComponent(em('10:30'))}`)).data.map((b: { id: string }) => b.id)).toEqual([
      criadas[1].id,
      criadas[2].id,
    ]);
    expect((await listar('external_ref=controlador_agendas:appointment:2')).data.map((b: { id: string }) => b.id)).toEqual([criadas[2].id]);
    expect((await app.inject({ method: 'GET', url: '/v1/bookings?cursor=lixo', headers: auth(chave) })).json().code).toBe('invalid_cursor');
  });

  it('isolamento: reserva e recurso de outro cliente → 404; escopo de reservas é exigido', async () => {
    const id = await recurso(chave);
    const reserva = (await reservar(chave, { resource_id: id, starts_at: em('08:00'), ends_at: em('09:00') })).json();
    expect((await app.inject({ method: 'GET', url: `/v1/bookings/${reserva.id}`, headers: auth(outro) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PATCH', url: `/v1/bookings/${reserva.id}`, headers: auth(outro), payload: { ends_at: em('10:00') } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/v1/bookings/${reserva.id}/cancel`, headers: auth(outro) })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/v1/bookings/nao-e-uuid', headers: auth(chave) })).statusCode).toBe(404);
    const alheio = await reservar(outro, { resource_id: id, starts_at: em('10:00'), ends_at: em('11:00') });
    expect(alheio.json().code).toBe('resource_not_found');
    expect((await app.inject({ method: 'GET', url: `/v1/bookings?resource=${id}`, headers: auth(outro) })).json().data).toEqual([]);
    expect((await app.inject({ method: 'GET', url: `/v1/bookings/${reserva.id}`, headers: auth(chave) })).json().status).toBe('confirmed');

    const r = await reservar(chaveA, { resource_id: id, starts_at: em('10:00'), ends_at: em('11:00') });
    expect(r.statusCode).toBe(403);
    expect(r.json().requiredScope).toBe('bookings:write');
  });
});

describe('webhooks de reservas', () => {
  it('created/moved/cancelled assinados, na transação da reserva, só para o cliente dono; falha reagenda', async () => {
    const recebidos: Array<{ headers: IncomingHttpHeaders; body: string }> = [];
    let responder = 200;
    const receptor = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        recebidos.push({ headers: req.headers, body });
        res.writeHead(responder).end();
      });
    });
    await new Promise<void>((ok) => receptor.listen(0, '127.0.0.1', ok));
    const url = `http://127.0.0.1:${(receptor.address() as AddressInfo).port}/agenda`;
    const config = loadConfig({ DATABASE_URL: pg.getConnectionUri(), APP_ENV: 'test' });
    try {
      const escopos = ['resources:read', 'resources:write', 'bookings:read', 'bookings:write', 'webhooks:manage'] as const;
      const k = (await createClient(db, 'Oficina webhooks', [...escopos])).key;
      const outro = (await createClient(db, 'Outro webhooks', [...escopos])).key;
      const criado = await app.inject({ method: 'POST', url: '/v1/webhooks', headers: auth(k), payload: { url } });
      expect(criado.statusCode).toBe(201);
      const { id: webhookId, secret } = criado.json();
      expect(secret).toMatch(/^whsec_/);
      expect((await app.inject({ method: 'GET', url: '/v1/webhooks', headers: auth(k) })).json().data[0]).not.toHaveProperty('secret');
      await app.inject({ method: 'POST', url: '/v1/webhooks', headers: auth(outro), payload: { url, events: ['booking.created'] } });

      const { id: recurso } = (await criarRecurso(k, { name: 'Box webhook' })).json();
      const reserva = (
        await app.inject({
          method: 'POST',
          url: '/v1/bookings',
          headers: auth(k),
          payload: { resource_id: recurso, starts_at: '2038-05-24T09:00:00-03:00', ends_at: '2038-05-24T10:00:00-03:00', external_ref: 'torque:workshop:1:bay:1' },
        })
      ).json();
      // Conflito (409) não gera evento: a transação voltou.
      await app.inject({
        method: 'POST',
        url: '/v1/bookings',
        headers: auth(k),
        payload: { resource_id: recurso, starts_at: '2038-05-24T09:00:00-03:00', ends_at: '2038-05-24T10:00:00-03:00' },
      });
      await app.inject({ method: 'PATCH', url: `/v1/bookings/${reserva.id}`, headers: auth(k), payload: { metadata: { so: 'metadados' } } });
      await app.inject({ method: 'PATCH', url: `/v1/bookings/${reserva.id}`, headers: auth(k), payload: { starts_at: '2038-05-24T11:00:00-03:00', ends_at: '2038-05-24T12:00:00-03:00' } });
      await app.inject({ method: 'POST', url: `/v1/bookings/${reserva.id}/cancel`, headers: auth(k) });
      await app.inject({ method: 'POST', url: `/v1/bookings/${reserva.id}/cancel`, headers: auth(k) });

      while ((await deliverDue({ db, config })) > 0);
      // As entregas saem em paralelo: a ordem de chegada não é garantida, o created_at do evento é.
      recebidos.sort((x, y) => (JSON.parse(x.body).created_at < JSON.parse(y.body).created_at ? -1 : 1));
      expect(recebidos.map((r) => JSON.parse(r.body).type)).toEqual(['booking.created', 'booking.moved', 'booking.cancelled']);
      for (const r of recebidos) {
        const assinatura = String(r.headers['x-agenda-signature']);
        const t = Number(/t=(\d+)/.exec(assinatura)![1]);
        expect(Math.abs(t - Date.now() / 1000)).toBeLessThan(60);
        expect(assinatura).toBe(sign(secret, r.body, t));
        const corpo = JSON.parse(r.body);
        expect(corpo).toMatchObject({ id: r.headers['x-agenda-delivery'], data: { id: reserva.id, resource_id: recurso, external_ref: 'torque:workshop:1:bay:1' } });
      }
      expect(JSON.parse(recebidos[1]!.body).data.starts_at).toBe('2038-05-24T11:00:00-03:00');
      expect(JSON.parse(recebidos[2]!.body).data.status).toBe('cancelled');

      // Receptor fora do ar (500): fica pending com attempts=1 e próxima tentativa no futuro.
      responder = 500;
      const segunda = (
        await app.inject({
          method: 'POST',
          url: '/v1/bookings',
          headers: auth(k),
          payload: { resource_id: recurso, starts_at: '2038-05-25T09:00:00-03:00', ends_at: '2038-05-25T10:00:00-03:00' },
        })
      ).json();
      expect(segunda.id).toBeDefined();
      while ((await deliverDue({ db, config })) > 0);
      const entregas = (await app.inject({ method: 'GET', url: `/v1/webhooks/${webhookId}/deliveries`, headers: auth(k) })).json().data;
      expect(entregas[0]).toMatchObject({ event: 'booking.created', status: 'pending', attempts: 1, last_status: 500 });
      expect(new Date(entregas[0].next_attempt_at).getTime()).toBeGreaterThan(Date.now());
      expect(entregas.filter((d: { status: string }) => d.status === 'delivered')).toHaveLength(3);

      expect((await app.inject({ method: 'GET', url: `/v1/webhooks/${webhookId}/deliveries`, headers: auth(outro) })).statusCode).toBe(404);
      expect((await app.inject({ method: 'DELETE', url: `/v1/webhooks/${webhookId}`, headers: auth(outro) })).statusCode).toBe(404);
      expect((await app.inject({ method: 'DELETE', url: `/v1/webhooks/${webhookId}`, headers: auth(k) })).statusCode).toBe(204);
      expect((await app.inject({ method: 'POST', url: '/v1/webhooks', headers: auth(chaveA), payload: { url } })).statusCode).toBe(403);

      // Regressão: pendentes de webhook desativado viram failed e não travam a fila dos outros.
      const restantes = (await app.inject({ method: 'GET', url: `/v1/webhooks/${webhookId}/deliveries`, headers: auth(k) })).json().data;
      expect(restantes.filter((d: { status: string }) => d.status === 'pending')).toHaveLength(0);
      expect(restantes[0]).toMatchObject({ status: 'failed', last_error: 'webhook desativado' });
      // Pendente "órfã" antiga (como as gravadas antes da correção) não pode ocupar o LIMIT.
      await db.query(
        `INSERT INTO webhook_deliveries (webhook_id, event, payload, next_attempt_at)
         SELECT $1, 'booking.created', '{"created_at":"2038-01-01T00:00:00Z","data":{}}'::jsonb, now() - interval '1 day'
           FROM generate_series(1, 3)`,
        [webhookId],
      );
      responder = 200;
      const novo = (await app.inject({ method: 'POST', url: '/v1/webhooks', headers: auth(k), payload: { url } })).json();
      recebidos.length = 0;
      await app.inject({
        method: 'POST',
        url: '/v1/bookings',
        headers: auth(k),
        payload: { resource_id: recurso, starts_at: '2038-05-26T09:00:00-03:00', ends_at: '2038-05-26T10:00:00-03:00' },
      });
      // LIMIT 1: com o bug, a órfã mais antiga ocupava a vaga e a rodada voltava 0 para sempre.
      while ((await deliverDue({ db, config }, 1)) > 0);
      expect(recebidos.map((r) => JSON.parse(r.body).type)).toContain('booking.created');
      expect(novo.id).not.toBe(webhookId);
    } finally {
      receptor.close();
    }
  });

  it('receptor que não responde só ocupa as vagas dele: o webhook de outro cliente sai na hora', async () => {
    let abertas = 0;
    const mudo = createServer(() => void abertas++); // aceita e nunca responde
    const recebidos: string[] = [];
    const saudavel = createServer((req, res) => {
      recebidos.push(String(req.headers['x-agenda-event']));
      req.resume();
      res.writeHead(200).end();
    });
    const filaLonga = createServer((req, res) => {
      req.resume();
      res.writeHead(200).end();
    });
    const urlDe = async (servidor: typeof mudo) => {
      await new Promise<void>((ok) => servidor.listen(0, '127.0.0.1', ok));
      return `http://127.0.0.1:${(servidor.address() as AddressInfo).port}/agenda`;
    };
    const config = loadConfig({ DATABASE_URL: pg.getConnectionUri(), APP_ENV: 'test' });
    const cliente = async (nome: string, url: string) => {
      const { key } = await createClient(db, nome, ['resources:read', 'resources:write', 'bookings:read', 'bookings:write', 'webhooks:manage']);
      const webhook = (await app.inject({ method: 'POST', url: '/v1/webhooks', headers: auth(key), payload: { url } })).json().id as string;
      const recurso = (await criarRecurso(key, { name: 'Box', capacity: 100 })).json().id as string;
      const reservar = () =>
        app.inject({
          method: 'POST',
          url: '/v1/bookings',
          headers: auth(key),
          payload: { resource_id: recurso, starts_at: '2038-05-27T09:00:00-03:00', ends_at: '2038-05-27T10:00:00-03:00' },
        });
      return { key, webhook, reservar };
    };
    const a = await cliente('Receptor mudo', await urlDe(mudo));
    const b = await cliente('Receptor saudável', await urlDe(saudavel));
    // Com uma vaga para cada um, a fila maior e mais antiga não passa na frente das duas.
    const c = await cliente('Fila longa', await urlDe(filaLonga));
    for (let i = 0; i < 4; i++) await c.reservar();
    await b.reservar();
    expect(await deliverDue({ db, config }, 2)).toBe(2);
    expect(recebidos).toHaveLength(1);
    while ((await deliverDue({ db, config })) > 0);
    recebidos.length = 0;

    for (let i = 0; i < 60; i++) expect((await a.reservar()).statusCode).toBe(201);

    const parar = startDeliveryLoop({ db, config }, 50, () => undefined);
    const esperar = async (pronto: () => boolean) => {
      for (let i = 0; i < 150 && !pronto(); i++) await new Promise((r) => setTimeout(r, 20));
    };
    try {
      await esperar(() => abertas >= MAX_IN_FLIGHT_PER_WEBHOOK);
      for (let i = 0; i < 12; i++) await b.reservar();
      await esperar(() => recebidos.length >= 12);
      expect(recebidos).toEqual(Array(12).fill('booking.created'));
      expect(abertas, 'o receptor mudo não passa do teto dele').toBe(MAX_IN_FLIGHT_PER_WEBHOOK);
    } finally {
      await app.inject({ method: 'DELETE', url: `/v1/webhooks/${a.webhook}`, headers: auth(a.key) });
      mudo.closeAllConnections();
      mudo.close();
      await parar();
      saudavel.close();
      filaLonga.close();
    }
    const doMudo = (await app.inject({ method: 'GET', url: `/v1/webhooks/${a.webhook}/deliveries`, headers: auth(a.key) })).json().data;
    expect(new Set(doMudo.map((d: { status: string }) => d.status)), 'desativado durante o envio: nada fica pendente').toEqual(new Set(['failed']));
  });

  it('em produção recusa URL http e rede privada', async () => {
    const prod = await buildApp({ config: loadConfig({ DATABASE_URL: pg.getConnectionUri(), APP_ENV: 'production' }), db });
    try {
      const k = (await createClient(db, 'Produção', ['webhooks:manage'])).key;
      const post = (url: string) => prod.inject({ method: 'POST', url: '/v1/webhooks', headers: auth(k), payload: { url } });
      expect((await post('http://example.com/hook')).json().code).toBe('insecure_webhook_url');
      expect((await post('https://127.0.0.1/hook')).json().code).toBe('webhook_url_not_allowed');
      expect((await post('https://169.254.169.254/latest/meta-data')).json().code).toBe('webhook_url_not_allowed');
    } finally {
      await prod.close();
    }
  });
});

describe('lembretes', () => {
  it('booking.reminder 1x por reserva na antecedência do recurso; mover reagenda; cancelada não lembra', async () => {
    const k = (await createClient(db, 'Lembretes', ['resources:read', 'resources:write', 'bookings:write', 'webhooks:manage'])).key;
    const hook = await app.inject({ method: 'POST', url: '/v1/webhooks', headers: auth(k), payload: { url: 'http://127.0.0.1:9/x', events: ['booking.reminder'] } });
    const webhookId = hook.json().id as string;
    const recurso = await criarRecurso(k, { name: 'Box lembrete', capacity: 5, reminder_offsets: [60, 60, 1440] });
    expect(recurso.json().reminder_offsets).toEqual([1440, 60]);
    const id = recurso.json().id as string;
    const daqui = (min: number) => new Date(Date.now() + min * 60_000).toISOString();
    const reservar = (inicio: number) =>
      app.inject({ method: 'POST', url: '/v1/bookings', headers: auth(k), payload: { resource_id: id, starts_at: daqui(inicio), ends_at: daqui(inicio + 30) } });
    const lembretes = async () =>
      (
        await db.query<{ payload: { data: { id: string; reminder_offset_minutes: number; starts_at: string } } }>(
          "SELECT payload FROM webhook_deliveries WHERE webhook_id = $1 AND event = 'booking.reminder' ORDER BY created_at",
          [webhookId],
        )
      ).rows.map((r) => r.payload.data);

    const em30 = (await reservar(30)).json(); // dentro de 60 min e de 24 h: os dois lembretes vencidos
    const em3h = (await reservar(180)).json(); // só o de 24 h
    const cancelada = (await reservar(20)).json();
    await app.inject({ method: 'POST', url: `/v1/bookings/${cancelada.id}/cancel`, headers: auth(k) });

    await emitDueReminders(db);
    await emitDueReminders(db); // de novo: nada repete
    const primeira = await lembretes();
    expect(primeira.map((l) => `${l.id === em30.id ? 'em30' : l.id === em3h.id ? 'em3h' : 'outra'}:${l.reminder_offset_minutes}`).sort()).toEqual([
      'em30:1440',
      'em30:60',
      'em3h:1440',
    ]);

    // Mover a de 3 h para daqui a 45 min: novo horário → lembrete de 60 min (e de 24 h) para ele.
    const movida0 = await app.inject({ method: 'PATCH', url: `/v1/bookings/${em3h.id}`, headers: auth(k), payload: { starts_at: daqui(45), ends_at: daqui(75) } });
    expect(movida0.statusCode).toBe(200);
    expect(await emitDueReminders(db)).toBe(2);
    const movida = (await lembretes()).filter((l) => l.id === em3h.id);
    expect(movida.map((l) => l.reminder_offset_minutes).sort()).toEqual([1440, 1440, 60].sort());
    expect(new Set(movida.map((l) => l.starts_at)).size).toBe(2);
    expect(await emitDueReminders(db)).toBe(0);

    // Recurso sem lembrete.
    const mudo = (await criarRecurso(k, { name: 'Sem lembrete', reminder_offsets: [] })).json();
    await app.inject({ method: 'POST', url: '/v1/bookings', headers: auth(k), payload: { resource_id: mudo.id, starts_at: daqui(10), ends_at: daqui(20) } });
    expect(await emitDueReminders(db)).toBe(0);
    expect((await criarRecurso(k, { name: 'Ruim', reminder_offsets: [1] })).statusCode).toBe(400);
  });

  it('cancelamento em andamento: a reserva travada é pulada e, cancelada, não recebe lembrete', async () => {
    const k = (await createClient(db, 'Corrida', ['resources:read', 'resources:write', 'bookings:write', 'webhooks:manage'])).key;
    const hook = await app.inject({ method: 'POST', url: '/v1/webhooks', headers: auth(k), payload: { url: 'http://127.0.0.1:9/x', events: ['booking.reminder'] } });
    const { id: recurso } = (await criarRecurso(k, { name: 'Box corrida', reminder_offsets: [60] })).json();
    const daqui = (min: number) => new Date(Date.now() + min * 60_000).toISOString();
    const reserva = (
      await app.inject({ method: 'POST', url: '/v1/bookings', headers: auth(k), payload: { resource_id: recurso, starts_at: daqui(30), ends_at: daqui(60) } })
    ).json();

    // Outra transação está no meio do cancelamento (linha já atualizada, ainda sem COMMIT).
    const cancelando = await db.connect();
    try {
      await cancelando.query('BEGIN');
      await cancelando.query("UPDATE bookings SET status = 'cancelled', cancelled_at = now() WHERE id = $1", [reserva.id]);
      const inicio = Date.now();
      expect(await emitDueReminders(db)).toBe(0); // pulada, sem esperar a trava
      expect(Date.now() - inicio).toBeLessThan(3000);
      await cancelando.query('COMMIT');
    } finally {
      cancelando.release();
    }
    expect(await emitDueReminders(db)).toBe(0);
    const { rows } = await db.query("SELECT 1 FROM webhook_deliveries WHERE webhook_id = $1 AND event = 'booking.reminder'", [hook.json().id]);
    expect(rows).toHaveLength(0);
  });
});

describe('manutenção e limites', () => {
  it('texto que o PostgreSQL não guarda ou JSON fundo demais → 400, não 500', async () => {
    const enviar = (payload: string) =>
      app.inject({ method: 'POST', url: '/v1/resources', headers: auth(chaveA, { 'content-type': 'application/json' }), payload });
    for (const payload of ['{"name":"a\\u0000b"}', '{"name":"a\\ud800b"}', `{"name":"a","x":${'['.repeat(20_000)}${']'.repeat(20_000)}}`]) {
      const r = await enviar(payload);
      expect(r.statusCode, payload.slice(0, 40)).toBe(400);
      expect(r.json().code).toBe('invalid_request');
    }
    expect((await app.inject({ method: 'GET', url: '/v1/resources?external_ref=a%00b', headers: auth(chaveA) })).statusCode).toBe(400);
    const texto = await app.inject({ method: 'POST', url: '/v1/resources', headers: auth(chaveA, { 'content-type': 'text/plain' }), payload: 'Box' });
    expect(texto.statusCode).toBe(415);
    const fim = { starts_at: '9999-12-31T23:00:00-12:00', ends_at: '9999-12-31T23:30:00-12:00' };
    const { id } = (await criarRecurso(chaveA, { name: 'Box ano 10000' })).json();
    const anoDezMil = await app.inject({ method: 'POST', url: '/v1/bookings', headers: auth(DEV_KEY), payload: { resource_id: id, ...fim } });
    expect([404, 422]).toContain(anoDezMil.statusCode);
    const { key } = await createClient(db, 'Ano 10000', ['resources:read', 'resources:write', 'bookings:read', 'bookings:write']);
    const deles = (await criarRecurso(key, { name: 'Box' })).json().id;
    const reserva = await app.inject({ method: 'POST', url: '/v1/bookings', headers: auth(key), payload: { resource_id: deles, ...fim } });
    expect(reserva.json().code).toBe('invalid_range');
    const disponivel = await app.inject({ method: 'GET', url: `/v1/availability?resource=${deles}&duration=30&from=${encodeURIComponent(fim.starts_at)}&to=${encodeURIComponent(fim.ends_at)}`, headers: auth(key) });
    expect(disponivel.json().code).toBe('invalid_range');
    const cursor = Buffer.from('-271821-04-20T00:00:00.000Z|0b9c6a5e-3f1d-4c2a-9e8b-7a6d5c4b3a21').toString('base64url');
    expect((await app.inject({ method: 'GET', url: `/v1/bookings?cursor=${cursor}`, headers: auth(key) })).json().code).toBe('invalid_cursor');
  });

  it('varredura apaga Idempotency-Key com mais de 24 h em lotes e mantém as recentes (que seguem repetindo)', async () => {
    const { key, client: { id: clientId } } = await createClient(db, 'Varredura', ['resources:read', 'resources:write']);
    for (const chave of ['velha-1', 'velha-2', 'velha-3']) {
      await db.query(
        "INSERT INTO idempotency_keys (client_id, key, fingerprint, created_at) VALUES ($1, $2, repeat('0', 64), now() - interval '25 hours')",
        [clientId, chave],
      );
    }
    const recente = await criarRecurso(key, { name: 'Recente' }, 'recente-1');
    expect(recente.statusCode).toBe(201);

    expect(await sweepIdempotencyKeys(db, 24, 2)).toBeGreaterThanOrEqual(3); // lote 2: precisa de mais de uma volta
    const { rows } = await db.query<{ key: string }>('SELECT key FROM idempotency_keys WHERE client_id = $1', [clientId]);
    expect(rows.map((r) => r.key)).toEqual(['recente-1']);
    const repetida = await criarRecurso(key, { name: 'Recente' }, 'recente-1');
    expect(repetida.statusCode).toBe(200);
    expect(repetida.json().id).toBe(recente.json().id);
    expect(await sweepIdempotencyKeys(db)).toBe(0);
  });

  it('queda das conexões com o PostgreSQL não derruba o processo: a próxima consulta abre outra', async () => {
    const quedas: string[] = [];
    const proprio = createPool(pg.getConnectionUri(), (erro) => quedas.push(erro.message));
    const outraApp = await buildApp({ config: loadConfig({ DATABASE_URL: pg.getConnectionUri(), APP_ENV: 'test' }), db: proprio });
    try {
      // Uma conexão ociosa e uma em uso: o pool só avisa sobre a primeira.
      const emUso = await proprio.connect();
      await proprio.query('SELECT 1');
      const { rows } = await emUso.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const ociosa = await proprio.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      await db.query('SELECT pg_terminate_backend(p) FROM unnest($1::int[]) AS p', [[rows[0]!.pid, ociosa.rows[0]!.pid]]);
      await expect(emUso.query('SELECT 1')).rejects.toThrow();
      emUso.release();
      let saude = 0;
      for (let i = 0; i < 100 && saude !== 200; i++) {
        saude = (await outraApp.inject({ method: 'GET', url: '/health' })).statusCode;
        if (saude !== 200) await new Promise((r) => setTimeout(r, 20));
      }
      expect(saude).toBe(200);
      expect(quedas.length).toBeGreaterThanOrEqual(1);
    } finally {
      await outraApp.close();
      await proprio.end();
    }
  });

  it('disponibilidade com mais de 5.000 horários livres → 422 window_too_large', async () => {
    const { id } = (await criarRecurso(chaveA, { name: 'Sem expediente', slot_minutes: 5 })).json();
    const consulta = (ate: string) =>
      app.inject({
        method: 'GET',
        url: `/v1/availability?resource=${id}&from=${encodeURIComponent('2038-03-01T00:00:00-03:00')}&to=${encodeURIComponent(ate)}&duration=5`,
        headers: auth(chaveA),
      });
    const grande = await consulta('2038-04-30T00:00:00-03:00'); // 60 dias × 288 horários
    expect(grande.statusCode).toBe(422);
    expect(grande.json().code).toBe('window_too_large');
    expect(grande.json().error.code).toBe('window_too_large');
    const dia = await consulta('2038-03-02T00:00:00-03:00');
    expect(dia.statusCode).toBe(200);
    expect(dia.json().data).toHaveLength(288);
  });
});

describe('holiday_calendar (driver calendario-api)', () => {
  const PROPRIO = 'ca:0b9c6a5e-3f1d-4c2a-9e8b-7a6d5c4b3a21';
  const feriado = (date: string, kind: string, closed: boolean): RemoteHoliday => ({ date, name: kind, kind, closed });
  // Contrato do GET /v1/holidays do calendario-api (o e2e contra o serviço real roda no CI dele).
  const calendarios: Record<string, RemoteHoliday[]> = {
    national: [feriado('2038-02-08', 'optional', false), feriado('2038-02-09', 'optional', false), feriado('2038-04-21', 'national', true)],
    banking: [feriado('2038-02-08', 'banking', true), feriado('2038-02-09', 'banking', true), feriado('2038-04-21', 'national', true)],
    [PROPRIO]: [feriado('2038-03-10', 'custom_closed', true)],
  };
  let falhar = false;
  const chamadas: Array<{ calendar: string; uf: string | null; year: number }> = [];
  const fake: HolidayProvider = {
    name: 'fake',
    async holidays(calendar, uf, year) {
      chamadas.push({ calendar, uf, year });
      if (falhar) throw new HolidayProviderError('fora do ar');
      const lista = calendarios[calendar];
      if (!lista) throw new HolidayProviderError('não existe', true);
      return lista.filter((h) => h.date.startsWith(`${year}-`));
    },
  };
  let appCal: FastifyInstance;
  let k: string;
  const pedir = (o: { method: 'GET' | 'POST' | 'PUT' | 'PATCH'; url: string; payload?: Record<string, unknown> }) =>
    appCal.inject({ ...o, headers: auth(k) });
  const diasLivres = async (id: string, de: string, ate: string) => {
    const r = await pedir({ method: 'GET', url: `/v1/availability?resource=${id}&from=${encodeURIComponent(`${de}T00:00:00-03:00`)}&to=${encodeURIComponent(`${ate}T00:00:00-03:00`)}&duration=60` });
    expect(r.statusCode).toBe(200);
    return [...new Set((r.json().data as Array<{ starts_at: string }>).map((x) => x.starts_at.slice(0, 10)))];
  };
  async function recursoCal(corpo: Record<string, unknown>) {
    const r = await pedir({ method: 'POST', url: '/v1/resources', payload: { name: 'Caixa', ...corpo } });
    expect(r.statusCode).toBe(201);
    const hours = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, start: '09:00', end: '12:00' }));
    await pedir({ method: 'PUT', url: `/v1/resources/${r.json().id}/hours`, payload: { hours } });
    return r.json() as { id: string; holiday_calendar: string | null };
  }

  beforeAll(async () => {
    appCal = await buildApp({ config: loadConfig({ DATABASE_URL: pg.getConnectionUri(), APP_ENV: 'test' }), db, holidays: fake });
    await appCal.ready();
    k = (await createClient(db, 'Banco', ['resources:read', 'resources:write', 'bookings:read', 'bookings:write'])).key;
  });
  afterAll(async () => {
    falhar = false;
    await appCal?.close();
  });

  it('sem driver (HOLIDAY_DRIVER=none) recusa holiday_calendar; null continua aceito', async () => {
    const r = await criarRecurso(chaveA, { name: 'Sem driver', holiday_calendar: 'banking' });
    expect(r.statusCode).toBe(422);
    expect(r.json().code).toBe('holiday_driver_disabled');
    const nulo = await criarRecurso(chaveA, { name: 'Sem driver', holiday_calendar: null });
    expect(nulo.statusCode).toBe(201);
    expect(nulo.json().holiday_calendar).toBeNull();
    expect((await criarRecurso(chaveA, { name: 'X', holiday_calendar: 'bancario' })).statusCode).toBe(400);
  });

  it('banking fecha a segunda e a terça de Carnaval; national (e sem calendário) deixa abertas', async () => {
    const banco = await recursoCal({ holiday_calendar: 'BANKING', uf: 'SP' });
    expect(banco.holiday_calendar).toBe('banking');
    expect(await diasLivres(banco.id, '2038-02-08', '2038-02-11')).toEqual(['2038-02-10']);
    expect(chamadas).toContainEqual({ calendar: 'banking', uf: 'SP', year: 2038 });
    const nacional = await recursoCal({ holiday_calendar: 'national' });
    expect(await diasLivres(nacional.id, '2038-02-08', '2038-02-11')).toEqual(['2038-02-08', '2038-02-09', '2038-02-10']);
    // Ponto facultativo do serviço fecha com closed_on_optional_holidays, como nos feriados embutidos.
    const fechaFacultativo = await recursoCal({ holiday_calendar: 'national', closed_on_optional_holidays: true });
    expect(await diasLivres(fechaFacultativo.id, '2038-02-08', '2038-02-11')).toEqual(['2038-02-10']);
    const embutido = await recursoCal({});
    expect(await diasLivres(embutido.id, '2038-02-08', '2038-02-11')).toEqual(['2038-02-08', '2038-02-09', '2038-02-10']);
  });

  it('reserva no Carnaval de recurso banking → 422 outside_hours; na quarta de Cinzas passa', async () => {
    const { id } = await recursoCal({ holiday_calendar: 'banking' });
    const reservar = (dia: string) =>
      pedir({ method: 'POST', url: '/v1/bookings', payload: { resource_id: id, starts_at: `${dia}T10:00:00-03:00`, ends_at: `${dia}T11:00:00-03:00` } });
    const carnaval = await reservar('2038-02-09');
    expect(carnaval.statusCode).toBe(422);
    expect(carnaval.json().code).toBe('outside_hours');
    expect((await reservar('2038-02-10')).statusCode).toBe(201);
  });

  it('calendário próprio: precisa existir no serviço; feriados do cliente continuam valendo', async () => {
    const inexistente = await pedir({ method: 'POST', url: '/v1/resources', payload: { name: 'X', holiday_calendar: 'ca:00000000-0000-4000-8000-000000000000' } });
    expect(inexistente.statusCode).toBe(422);
    expect(inexistente.json().code).toBe('holiday_calendar_not_found');
    const { id } = await recursoCal({ holiday_calendar: PROPRIO });
    expect((await pedir({ method: 'POST', url: '/v1/holidays', payload: { date: '2038-03-11', name: 'Aniversário da cidade' } })).statusCode).toBe(201);
    expect(await diasLivres(id, '2038-03-08', '2038-03-13')).toEqual(['2038-03-08', '2038-03-09', '2038-03-12']);
    // Com calendário do serviço, os nacionais/estaduais embutidos não entram (o serviço já os herda na base);
    // este calendário falso não tem 21/04, então o dia abre.
    expect(await diasLivres(id, '2038-04-21', '2038-04-22')).toEqual(['2038-04-21']);
  });

  it('calendario-api fora do ar → fail-open com os feriados embutidos (Tiradentes fecha, Carnaval abre)', async () => {
    const { id } = await recursoCal({ holiday_calendar: 'banking' });
    falhar = true;
    try {
      expect(await diasLivres(id, '2038-02-08', '2038-02-11')).toEqual(['2038-02-08', '2038-02-09', '2038-02-10']);
      expect(await diasLivres(id, '2038-04-20', '2038-04-23')).toEqual(['2038-04-20', '2038-04-22']);
      // Trocar para calendário próprio sem conseguir conferir → 503 (não grava às cegas).
      const patch = await pedir({ method: 'PATCH', url: `/v1/resources/${id}`, payload: { holiday_calendar: PROPRIO } });
      expect(patch.statusCode).toBe(503);
      expect(patch.json().code).toBe('holiday_provider_unavailable');
    } finally {
      falhar = false;
    }
  });

  it('calendario-api lento não segura a trava do recurso nem as conexões: 12 reservas esperam fora da transação', async () => {
    const { id } = await recursoCal({ holiday_calendar: 'banking', capacity: 12 });
    let liberar: () => void = () => undefined;
    const portao = new Promise<void>((r) => (liberar = r));
    let esperando = 0;
    const lento: HolidayProvider = {
      name: 'lento',
      async holidays() {
        esperando++;
        await portao;
        throw new HolidayProviderError('tempo esgotado');
      },
    };
    const appLenta = await buildApp({ config: loadConfig({ DATABASE_URL: pg.getConnectionUri(), APP_ENV: 'test' }), db, holidays: lento });
    try {
      const reservas = Array.from({ length: 12 }, () =>
        appLenta.inject({
          method: 'POST',
          url: '/v1/bookings',
          headers: auth(k),
          payload: { resource_id: id, starts_at: '2038-06-14T09:00:00-03:00', ends_at: '2038-06-14T10:00:00-03:00' },
        }),
      );
      for (let i = 0; i < 200 && esperando < 12; i++) await new Promise((r) => setTimeout(r, 10));
      expect(esperando, 'todas buscam ao mesmo tempo, sem fila na trava').toBe(12);
      // Com as 12 esperando o serviço, outro cliente segue atendido e o recurso aceita mudança.
      expect((await app.inject({ method: 'GET', url: '/v1/me', headers: auth(chaveA) })).statusCode).toBe(200);
      expect((await pedir({ method: 'PATCH', url: `/v1/resources/${id}`, payload: { name: 'Caixa 2' } })).statusCode).toBe(200);
      liberar();
      expect((await Promise.all(reservas)).map((r) => r.statusCode)).toEqual(Array(12).fill(201));
      expect(esperando, 'a falha não é buscada de novo dentro da transação').toBe(12);

      const primeira = (await Promise.all(reservas))[0]!.json();
      const mover = await appLenta.inject({
        method: 'PATCH',
        url: `/v1/bookings/${primeira.id}`,
        headers: auth(k),
        payload: { starts_at: '2038-06-14T10:00:00-03:00', ends_at: '2038-06-14T11:00:00-03:00' },
      });
      expect(mover.statusCode).toBe(200);
      expect(esperando).toBe(13);
    } finally {
      liberar();
      await appLenta.close();
    }
  });

  it('PATCH troca e limpa o calendário (null volta aos feriados embutidos)', async () => {
    const { id } = await recursoCal({ holiday_calendar: 'banking' });
    const limpo = await pedir({ method: 'PATCH', url: `/v1/resources/${id}`, payload: { holiday_calendar: null } });
    expect(limpo.statusCode).toBe(200);
    expect(limpo.json().holiday_calendar).toBeNull();
    expect(await diasLivres(id, '2038-02-08', '2038-02-11')).toEqual(['2038-02-08', '2038-02-09', '2038-02-10']);
    const proprio = await pedir({ method: 'PATCH', url: `/v1/resources/${id}`, payload: { holiday_calendar: PROPRIO } });
    expect(proprio.json().holiday_calendar).toBe(PROPRIO);
  });
});

describe('contrato OpenAPI', () => {
  it('erros comuns documentados; 413 e 415 só onde há corpo; 503 só onde o calendário é conferido', () => {
    const { paths } = app.swagger() as unknown as { paths: Record<string, Record<string, { responses: Record<string, unknown> }>> };
    const status = (rota: string, metodo: string) => Object.keys(paths[rota]![metodo]!.responses);
    expect(status('/v1/resources', 'post')).toEqual(expect.arrayContaining(['400', '413', '415', '422', '500', '503']));
    expect(status('/v1/resources/{id}', 'patch')).toContain('503');
    expect(status('/v1/bookings', 'post')).not.toContain('503');
    expect(status('/v1/bookings', 'get')).toContain('500');
    expect(status('/v1/bookings', 'get')).not.toContain('413');
  });

  // Último bloco do arquivo: o vitest roda os testes na ordem, então aqui a suíte inteira já passou pelo app.
  it('toda resposta 2xx JSON da suíte bate com o schema documentado', () => {
    expect(contrato.violacoes).toEqual([]);
    expect(contrato.conferidas.size).toBeGreaterThanOrEqual(15);
  });
});
