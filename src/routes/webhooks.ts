import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Deps } from '../app.js';
import { authenticate, requireScope } from '../auth.js';
import { assertPublicHost } from '../netguard.js';
import { ProblemError } from '../problem.js';
import { generateSecret, WEBHOOK_EVENTS, webhooksAllowPrivate } from '../webhooks.js';

interface WebhookRow {
  id: string;
  url: string;
  events: string[];
  active: boolean;
  created_at: Date;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const presentWebhook = (w: WebhookRow) => ({ id: w.id, url: w.url, events: w.events, active: w.active, created_at: w.created_at.toISOString() });

export function webhooksRoutes({ db, config }: Deps): FastifyPluginAsync {
  async function owned(clientId: string, id: string): Promise<WebhookRow> {
    const { rows } = UUID.test(id)
      ? await db.query<WebhookRow>('SELECT id, url, events, active, created_at FROM webhooks WHERE id = $1 AND client_id = $2', [id, clientId])
      : { rows: [] as WebhookRow[] };
    if (!rows[0]) throw new ProblemError(404, 'webhook_not_found', 'Webhook não encontrado.');
    return rows[0];
  }

  return async (instancia) => {
    const app = instancia.withTypeProvider<ZodTypeProvider>();
    app.addHook('onRequest', authenticate(db));
    const escopo = { preHandler: requireScope('webhooks:manage') };
    const params = z.object({ id: z.string() });

    app.post(
      '/v1/webhooks',
      {
        ...escopo,
        schema: {
          body: z
            .object({
              url: z.url({ protocol: /^https?$/ }).max(2000),
              events: z.array(z.enum(WEBHOOK_EVENTS)).min(1).default([...WEBHOOK_EVENTS]),
            })
            .strict(),
        },
      },
      async (request, reply) => {
        const { url, events } = request.body;
        if (config.APP_ENV === 'production' && !url.startsWith('https://')) {
          throw new ProblemError(422, 'insecure_webhook_url', 'Em produção o webhook precisa ser https.');
        }
        if (!webhooksAllowPrivate(config)) {
          try {
            await assertPublicHost(url);
          } catch {
            // Mesma resposta para "não resolve" e "rede privada": a API não serve de sonda da rede interna.
            throw new ProblemError(422, 'webhook_url_not_allowed', 'A URL do webhook precisa apontar para um endereço público na internet.');
          }
        }
        const secret = generateSecret();
        const { rows } = await db.query<WebhookRow>(
          'INSERT INTO webhooks (client_id, url, secret, events) VALUES ($1, $2, $3, $4) RETURNING id, url, events, active, created_at',
          [request.client.id, url, secret, [...new Set(events)]],
        );
        // O segredo aparece só aqui: guarde-o para conferir a assinatura das entregas.
        return reply.code(201).header('location', `/v1/webhooks/${rows[0]!.id}`).send({ ...presentWebhook(rows[0]!), secret });
      },
    );

    app.get('/v1/webhooks', escopo, async (request) => {
      const { rows } = await db.query<WebhookRow>(
        'SELECT id, url, events, active, created_at FROM webhooks WHERE client_id = $1 ORDER BY created_at DESC',
        [request.client.id],
      );
      return { data: rows.map(presentWebhook) };
    });

    app.delete('/v1/webhooks/:id', { ...escopo, schema: { params } }, async (request, reply) => {
      await owned(request.client.id, request.params.id);
      // Desativa e encerra as entregas pendentes: elas não podem mais sair e não devem ocupar a fila.
      await db.query(
        `WITH w AS (UPDATE webhooks SET active = false WHERE id = $1 RETURNING id)
         UPDATE webhook_deliveries SET status = 'failed', last_error = 'webhook desativado'
          WHERE webhook_id IN (SELECT id FROM w) AND status = 'pending'`,
        [request.params.id],
      );
      return reply.code(204).send();
    });

    app.get('/v1/webhooks/:id/deliveries', { ...escopo, schema: { params } }, async (request) => {
      await owned(request.client.id, request.params.id);
      const { rows } = await db.query<{
        id: string;
        event: string;
        status: string;
        attempts: number;
        next_attempt_at: Date;
        last_status: number | null;
        last_error: string | null;
        created_at: Date;
        delivered_at: Date | null;
      }>(
        `SELECT id, event, status, attempts, next_attempt_at, last_status, last_error, created_at, delivered_at
           FROM webhook_deliveries WHERE webhook_id = $1 ORDER BY created_at DESC LIMIT 50`,
        [request.params.id],
      );
      return {
        data: rows.map((d) => ({
          id: d.id,
          event: d.event,
          status: d.status,
          attempts: d.attempts,
          last_status: d.last_status,
          last_error: d.last_error,
          next_attempt_at: d.status === 'pending' ? d.next_attempt_at.toISOString() : null,
          created_at: d.created_at.toISOString(),
          delivered_at: d.delivered_at?.toISOString() ?? null,
        })),
      };
    });
  };
}
