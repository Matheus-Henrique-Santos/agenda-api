import type { FastifyPluginAsync } from 'fastify';
import type { Deps } from '../app.js';
import { ping } from '../db.js';

export function healthRoutes({ db }: Deps): FastifyPluginAsync {
  return async (app) => {
    app.get('/health', async (_request, reply) => {
      const banco = await ping(db);
      return reply.code(banco ? 200 : 503).send({ status: banco ? 'ok' : 'degraded', database: banco ? 'up' : 'down' });
    });
  };
}
