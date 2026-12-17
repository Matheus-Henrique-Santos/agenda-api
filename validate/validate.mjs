#!/usr/bin/env node
// Validação local do agenda-api: `./dev.sh validate` ou `.\dev.ps1 Validate`.
// Cria um recurso novo a cada execução e o desativa no fim; pode rodar várias vezes no mesmo banco.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { client, main } from './runner.mjs';

const run = randomUUID().slice(0, 8);
const ref = `validate:${run}`;

/** Primeira segunda-feira a partir de 14 dias que não é feriado ("YYYY-MM-DD"). */
async function openMonday(api) {
  for (let ahead = 14; ahead < 60; ahead++) {
    const date = new Date(Date.now() + ahead * 86_400_000);
    if (date.getUTCDay() !== 1) continue;
    const day = date.toISOString().slice(0, 10);
    const { json } = await api('GET', `/v1/holidays?year=${day.slice(0, 4)}&uf=SP`);
    if (!json.data.some((holiday) => holiday.date === day)) return day;
  }
  throw new Error('nenhuma segunda-feira livre de feriado');
}

const flows = [
  {
    name: 'Saúde, contrato OpenAPI e documentação',
    async run({ anonymous }) {
      assert.equal((await anonymous('GET', '/health')).json.database, 'up');
      const { json } = await anonymous('GET', '/openapi.json');
      assert.ok(json.paths['/v1/bookings'], 'o contrato não traz /v1/bookings');
      await anonymous('GET', '/docs/');
      return `${Object.keys(json.paths).length} rotas`;
    },
  },
  {
    name: 'Chave dev identifica o Matheus; sem chave, 401',
    async run({ api, anonymous }) {
      assert.equal((await api('GET', '/v1/me')).json.name, 'Matheus');
      assert.equal((await anonymous('GET', '/v1/me', { status: 401 })).json.code, 'unauthorized');
    },
  },
  {
    name: 'Cadastra um recurso; repetir a Idempotency-Key devolve o mesmo',
    async run({ api, state }) {
      const request = { headers: { 'Idempotency-Key': `recurso-${run}` }, body: { name: `Box ${run}`, external_ref: ref, uf: 'SP' } };
      const created = await api('POST', '/v1/resources', { ...request, status: 201 });
      const repeated = await api('POST', '/v1/resources', { ...request, status: 200 });
      assert.equal(repeated.json.id, created.json.id);
      state.resource = created.json.id;
    },
  },
  {
    name: 'Define o expediente e recusa horários sobrepostos',
    async run({ api, need, state }) {
      const path = `/v1/resources/${need('resource')}/hours`;
      await api('PUT', path, { body: { hours: [{ weekday: 1, start: '08:00', end: '12:00' }] } });
      const overlapping = [{ weekday: 1, start: '08:00', end: '12:00' }, { weekday: 1, start: '11:00', end: '14:00' }];
      assert.equal((await api('PUT', path, { body: { hours: overlapping }, status: 422 })).json.code, 'overlapping_intervals');
      state.open = true;
    },
  },
  {
    name: 'Feriados nacionais, estaduais e pontos facultativos',
    async run({ api, save }) {
      const { json } = await api('GET', '/v1/holidays?year=2027&uf=SP');
      const type = (date) => json.data.find((holiday) => holiday.date === date)?.type;
      assert.equal(type('2027-05-27'), 'optional', 'Corpus Christi');
      assert.equal(type('2027-07-09'), 'state', '9 de julho em SP');
      save('feriados-2027-sp.json', JSON.stringify(json.data, null, 2));
      return `${json.data.length} datas em 2027`;
    },
  },
  {
    name: 'Mostra os horários livres do dia',
    async run({ api, need, state }) {
      need('open');
      const day = await openMonday(api);
      state.free = async () => {
        const query = new URLSearchParams({ resource: need('resource'), duration: '60', from: `${day}T00:00:00-03:00`, to: `${day}T23:59:00-03:00` });
        return (await api('GET', `/v1/availability?${query}`)).json.data.map((slot) => slot.starts_at.slice(11, 16));
      };
      state.at = (time) => `${day}T${time}:00-03:00`;
      const free = await state.free();
      assert.equal(free[0], '08:00');
      assert.equal(free.at(-1), '11:00');
      return `${day}: ${free.join(', ')}`;
    },
  },
  {
    name: 'Reserva, recusa o horário ocupado, remarca e cancela',
    async run({ api, need }) {
      const at = need('at');
      const free = need('free');
      const body = { resource_id: need('resource'), starts_at: at('09:00'), ends_at: at('10:00'), external_ref: ref };
      const headers = { 'Idempotency-Key': `reserva-${run}` };
      const { json: booking } = await api('POST', '/v1/bookings', { headers, body, status: 201 });
      assert.equal((await api('POST', '/v1/bookings', { headers, body, status: 200 })).json.id, booking.id);
      assert.equal((await api('POST', '/v1/bookings', { body, status: 409 })).json.code, 'slot_unavailable');
      assert.ok(!(await free()).includes('09:00'), '09:00 devia estar ocupado');

      await api('PATCH', `/v1/bookings/${booking.id}`, { body: { resource_id: body.resource_id, starts_at: at('11:00'), ends_at: at('12:00') } });
      const moved = await free();
      assert.ok(moved.includes('09:00') && !moved.includes('11:00'), moved.join());

      assert.equal((await api('POST', `/v1/bookings/${booking.id}/cancel`)).json.status, 'cancelled');
      assert.ok((await free()).includes('11:00'), '11:00 devia ter voltado');
      const { json: listed } = await api('GET', `/v1/bookings?external_ref=${encodeURIComponent(ref)}&status=cancelled`);
      assert.deepEqual(listed.data.map((item) => item.id), [booking.id]);
    },
  },
  {
    name: 'Cadastra e remove um webhook com segredo próprio',
    async run({ api }) {
      const { json } = await api('POST', '/v1/webhooks', { body: { url: 'http://127.0.0.1:9/validate' }, status: 201 });
      assert.match(json.secret, /^whsec_/);
      await api('DELETE', `/v1/webhooks/${json.id}`, { status: 204 });
    },
  },
  {
    name: 'Desativa o recurso da validação',
    async run({ api, need }) {
      await api('DELETE', `/v1/resources/${need('resource')}`, { status: 204 });
    },
  },
];

await main({
  service: 'agenda-api',
  defaults: { baseUrl: 'http://localhost:8110', key: 'ag_dev_matheus_123' },
  flows,
  makeContext: ({ baseUrl, key }) => ({
    anonymous: client(baseUrl),
    api: client(baseUrl, { Authorization: `Bearer ${key}` }),
  }),
});
