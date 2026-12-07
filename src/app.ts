import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { ProblemError, sendProblem } from './problem.js';
import { availabilityRoutes } from './routes/availability.js';
import { bookingsRoutes } from './routes/bookings.js';
import { healthRoutes } from './routes/health.js';
import { holidaysRoutes } from './routes/holidays.js';
import { meRoutes } from './routes/me.js';
import { resourcesRoutes } from './routes/resources.js';
import { webhooksRoutes } from './routes/webhooks.js';

export interface Deps {
  config: Config;
  db: Db;
}

export async function buildApp(deps: Deps, opcoes: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opcoes.logger ? { level: 'info', redact: ['req.headers.authorization'] } : false,
    bodyLimit: 64 * 1024,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  app.setNotFoundHandler((request, reply) =>
    sendProblem(reply, new ProblemError(404, 'not_found', `Rota ${request.method} ${request.url} não existe.`)),
  );

  app.setErrorHandler((erro: FastifyError, request, reply) => {
    if (erro instanceof ProblemError) return sendProblem(reply, erro);
    if (erro.validation) {
      const campos = erro.validation.map((v) => ({
        field: v.instancePath.replace(/^\//, '').replaceAll('/', '.') || String(v.params?.['missingProperty'] ?? ''),
        message: v.message ?? 'inválido',
      }));
      return sendProblem(reply, new ProblemError(400, 'invalid_request', 'Requisição inválida.', { errors: campos }));
    }
    if (erro.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return sendProblem(reply, new ProblemError(413, 'payload_too_large', 'O corpo da requisição é grande demais.'));
    }
    if (erro.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
      return sendProblem(reply, new ProblemError(415, 'unsupported_media_type', 'Envie o corpo como application/json.'));
    }
    const status = erro.statusCode ?? 500;
    if (status < 500) {
      return sendProblem(reply, new ProblemError(status, 'invalid_request', erro.message));
    }
    request.log.error({ err: erro }, 'erro não tratado');
    return sendProblem(reply, new ProblemError(500, 'internal_error', 'Erro interno. Tente de novo mais tarde.'));
  });

  await app.register(healthRoutes(deps));
  await app.register(meRoutes(deps));
  await app.register(resourcesRoutes(deps));
  await app.register(holidaysRoutes(deps));
  await app.register(availabilityRoutes(deps));
  await app.register(bookingsRoutes(deps));
  await app.register(webhooksRoutes(deps));
  return app;
}
