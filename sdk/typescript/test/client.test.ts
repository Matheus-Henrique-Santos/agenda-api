import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Agenda, AgendaError, signWebhook, verifyWebhook, WebhookSignatureError } from '../src/index.js';

interface Chamada {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
}

/** fetch falso: registra a chamada e devolve a resposta da fila. */
function fakeFetch(respostas: Array<{ status: number; body?: unknown; headers?: Record<string, string> }>) {
  const chamadas: Chamada[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    chamadas.push({
      method: String(init.method),
      url,
      headers: init.headers as Record<string, string>,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    const r = respostas.shift()!;
    const corpo = r.status === 204 ? null : JSON.stringify(r.body ?? {});
    return new Response(corpo, {
      status: r.status,
      headers: { 'content-type': r.status >= 400 ? 'application/problem+json' : 'application/json', ...(r.headers ?? {}) },
    });
  }) as unknown as typeof fetch;
  return { impl, chamadas };
}

const reserva = {
  id: 'b1',
  resource_id: 'r1',
  starts_at: '2026-12-08T09:00:00-03:00',
  ends_at: '2026-12-08T10:00:00-03:00',
  status: 'confirmed',
  external_ref: 'os-1',
  metadata: {},
  cancelled_at: null,
  created_at: '2026-12-07T12:00:00.000Z',
  updated_at: '2026-12-07T12:00:00.000Z',
};

describe('Agenda', () => {
  it('envia a chave Bearer e a Idempotency-Key e informa replay', async () => {
    const { impl, chamadas } = fakeFetch([
      { status: 201, body: reserva, headers: { 'idempotent-replayed': 'false' } },
      { status: 200, body: reserva, headers: { 'idempotent-replayed': 'true' } },
    ]);
    const agenda = new Agenda({ apiKey: 'ag_dev_matheus_123', baseUrl: 'http://agenda.test/', fetch: impl });
    const pedido = { resource_id: 'r1', starts_at: reserva.starts_at, ends_at: reserva.ends_at, external_ref: 'os-1' };
    expect((await agenda.book(pedido, 'os-1-agendamento')).replayed).toBe(false);
    const repetida = await agenda.book(pedido, 'os-1-agendamento');
    expect(repetida).toEqual({ booking: reserva, replayed: true });
    expect(chamadas[0]).toMatchObject({
      method: 'POST',
      url: 'http://agenda.test/v1/bookings',
      headers: { authorization: 'Bearer ag_dev_matheus_123', 'idempotency-key': 'os-1-agendamento', 'content-type': 'application/json' },
      body: pedido,
    });
  });

  it('monta a query da disponibilidade e da listagem sem campos vazios', async () => {
    const { impl, chamadas } = fakeFetch([
      { status: 200, body: { data: [{ starts_at: 'a', ends_at: 'b' }] } },
      { status: 200, body: { data: [], next_cursor: null } },
      { status: 200, body: { data: [], next_cursor: null } },
    ]);
    const agenda = new Agenda({ apiKey: 'k', fetch: impl });
    expect(await agenda.availability('r1', '2026-12-08T00:00:00-03:00', '2026-12-09T00:00:00-03:00', 60)).toHaveLength(1);
    await agenda.listBookings({ resource: 'r1', status: 'confirmed', cursor: undefined });
    expect(await agenda.findResourceByExternalRef('torque:bay:3')).toBeNull();
    const u = new URL(chamadas[0]!.url);
    expect(u.origin + u.pathname).toBe('http://localhost:8110/v1/availability');
    expect(Object.fromEntries(u.searchParams)).toEqual({
      resource: 'r1',
      from: '2026-12-08T00:00:00-03:00',
      to: '2026-12-09T00:00:00-03:00',
      duration: '60',
    });
    expect(chamadas[1]!.url).toBe('http://localhost:8110/v1/bookings?resource=r1&status=confirmed');
    expect(chamadas[2]!.url).toBe('http://localhost:8110/v1/resources?external_ref=torque%3Abay%3A3&limit=1');
  });

  it('erro problem+json vira AgendaError com code; 409 marca slotUnavailable; 204 sem corpo', async () => {
    const { impl, chamadas } = fakeFetch([
      { status: 409, body: { status: 409, code: 'slot_unavailable', detail: 'Horário ocupado.' } },
      { status: 503, body: 'fora' },
      { status: 204 },
    ]);
    const agenda = new Agenda({ apiKey: 'k', fetch: impl });
    const erro = await agenda.book({ resource_id: 'r1', starts_at: 'a', ends_at: 'b' }).catch((e: unknown) => e);
    expect(erro).toBeInstanceOf(AgendaError);
    expect(erro).toMatchObject({ status: 409, code: 'slot_unavailable', detail: 'Horário ocupado.', slotUnavailable: true, retryable: false });
    expect(await agenda.cancelBooking('b1').catch((e: AgendaError) => e.retryable)).toBe(true);
    await expect(agenda.deleteWebhook('w1')).resolves.toBeUndefined();
    expect(chamadas[1]!.body).toBeUndefined();
    expect(chamadas[1]!.headers['content-type']).toBeUndefined();
  });

  it('exige a apiKey', () => {
    expect(() => new Agenda({ apiKey: '' })).toThrow(/apiKey/);
  });
});

describe('verifyWebhook', () => {
  const corpo = JSON.stringify({ id: 'evt_1', type: 'booking.created', created_at: '2026-12-07T12:00:00Z', data: { id: 'b1' } });
  const agora = 1_765_000_000;

  it('assina como HMAC-SHA256 de "t.corpo" e aceita a própria assinatura', async () => {
    const header = await signWebhook('whsec_teste', corpo, agora);
    expect(header).toBe(`t=${agora},v1=${createHmac('sha256', 'whsec_teste').update(`${agora}.${corpo}`).digest('hex')}`);
    const evento = await verifyWebhook(corpo, header, 'whsec_teste', { now: () => agora * 1000 });
    expect(evento.type).toBe('booking.created');
  });

  it('recusa segredo errado, corpo alterado, cabeçalho ausente e replay antigo', async () => {
    const header = await signWebhook('whsec_teste', corpo, agora);
    const agoraMs = () => agora * 1000;
    await expect(verifyWebhook(corpo, header, 'whsec_outro', { now: agoraMs })).rejects.toThrow(WebhookSignatureError);
    await expect(verifyWebhook(corpo.replace('b1', 'b2'), header, 'whsec_teste', { now: agoraMs })).rejects.toThrow('não confere');
    await expect(verifyWebhook(corpo, undefined, 'whsec_teste')).rejects.toThrow('ausente');
    await expect(verifyWebhook(corpo, 'v1=abc', 'whsec_teste')).rejects.toThrow('malformado');
    await expect(verifyWebhook(corpo, header, 'whsec_teste', { now: () => (agora + 301) * 1000 })).rejects.toThrow('janela');
  });
});
