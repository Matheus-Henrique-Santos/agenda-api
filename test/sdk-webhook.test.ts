import { describe, expect, it } from 'vitest';
import { verifyWebhook } from '../sdk/typescript/src/index.js';
import { deliveryBody, sign } from '../src/webhooks.js';

// Garante que o SDK publicado confere exatamente o que o servidor assina e entrega.
describe('SDK TypeScript x servidor', () => {
  it('verifyWebhook aceita a assinatura de sign() sobre o corpo de deliveryBody() e recusa outro segredo', async () => {
    const corpo = deliveryBody('d1', 'booking.moved', {
      created_at: '2026-12-07T12:00:00.000000Z',
      data: { id: 'b1', resource_id: 'r1', starts_at: '2026-12-08T09:00:00-03:00', ends_at: '2026-12-08T10:00:00-03:00', status: 'confirmed', external_ref: null, metadata: {} },
    });
    const t = Math.floor(Date.now() / 1000);
    const cabecalho = sign('whsec_abc', corpo, t);
    const evento = await verifyWebhook(corpo, cabecalho, 'whsec_abc');
    expect(evento).toMatchObject({ id: 'd1', type: 'booking.moved', data: { id: 'b1', resource_id: 'r1' } });
    await expect(verifyWebhook(corpo, cabecalho, 'whsec_xyz')).rejects.toThrow('não confere');
  });
});
