# @agenda-api/client

Cliente TypeScript da [agenda-api](../../README.md), sem dependências: usa `fetch` e Web Crypto do runtime (Node 20+, Bun, Deno, edge).

## Instalação

Ainda não está no npm: gere o `dist` e instale a partir do diretório.

```bash
git clone https://github.com/Matheus-Henrique-Santos/agenda-api.git
cd agenda-api/sdk/typescript && npm ci && npm run build
cd ../../../seu-projeto && npm install ../agenda-api/sdk/typescript
```

## Uso

```ts
import { Agenda, AgendaError } from '@agenda-api/client';

const agenda = new Agenda({ apiKey: process.env.AGENDA_KEY!, baseUrl: 'http://localhost:8110' });

// Recurso (box, sala, profissional) — idempotente pela chave
const { resource } = await agenda.createResource(
  { name: 'Box 3', external_ref: 'torque:bay:3', capacity: 1, timezone: 'America/Sao_Paulo', uf: 'SP' },
  'torque-bay-3',
);
await agenda.setHours(resource.id, [
  { weekday: 1, start: '08:00', end: '12:00' }, // segunda-feira (0 = domingo)
  { weekday: 1, start: '13:00', end: '18:00' },
]);

// Horários livres de 60 min numa segunda-feira e reserva do primeiro
const livres = await agenda.availability(resource.id, '2027-05-24T00:00:00-03:00', '2027-05-25T00:00:00-03:00', 60);
const primeiro = livres[0];
if (!primeiro) throw new Error('Sem horário livre nesse dia (feriado, exceção ou agenda cheia).');
try {
  const { booking } = await agenda.book(
    { resource_id: resource.id, starts_at: primeiro.starts_at, ends_at: primeiro.ends_at, external_ref: 'os-42' },
    'os-42-agendamento', // repetir com a mesma chave devolve a mesma reserva
  );
  await agenda.moveBooking(booking.id, { starts_at: '2027-05-24T14:00:00-03:00', ends_at: '2027-05-24T15:00:00-03:00' });
} catch (e) {
  if (e instanceof AgendaError && e.slotUnavailable) {/* alguém reservou antes: ofereça outro horário */}
  else if (e instanceof AgendaError && e.code === 'outside_hours') {/* fora do expediente ou feriado */}
  else throw e;
}
```

## Webhook

```ts
import { verifyWebhook, WebhookSignatureError } from '@agenda-api/client';

// Express: use o corpo CRU (express.raw), não o JSON re-serializado.
app.post('/webhooks/agenda', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const evento = await verifyWebhook(req.body.toString('utf8'), req.header('x-agenda-signature'), process.env.AGENDA_WEBHOOK_SECRET!);
    // evento.type: booking.created | booking.moved | booking.cancelled | booking.reminder
    // As entregas podem repetir: deduplique por evento.id.
    res.sendStatus(204);
  } catch (e) {
    res.sendStatus(e instanceof WebhookSignatureError ? 400 : 500);
  }
});
```
