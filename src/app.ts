import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { jsonSchemaTransform, serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { DEV_KEY } from './keys.js';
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

  await registerOpenApi(app);
  // A chave dev é pública (README, scripts): em production nunca autentica, mesmo que exista no
  // banco (ex.: dump de desenvolvimento restaurado). Hook na raiz vale para todas as rotas.
  if (deps.config.APP_ENV === 'production') {
    app.addHook('onRequest', async (request) => {
      const [esquema, chave] = (request.headers.authorization ?? '').split(' ', 2);
      if (esquema?.toLowerCase() === 'bearer' && chave === DEV_KEY) {
        throw new ProblemError(401, 'unauthorized', 'Chave de API inválida ou desativada.');
      }
    });
  }
  await app.register(healthRoutes(deps));
  await app.register(meRoutes(deps));
  await app.register(resourcesRoutes(deps));
  await app.register(holidaysRoutes(deps));
  await app.register(availabilityRoutes(deps));
  await app.register(bookingsRoutes(deps));
  await app.register(webhooksRoutes(deps));
  return app;
}

const TAGS: Array<[prefixo: string, tag: string]> = [
  ['/v1/resources', 'Recursos e expediente'],
  ['/v1/holidays', 'Feriados'],
  ['/v1/availability', 'Disponibilidade'],
  ['/v1/bookings', 'Reservas'],
  ['/v1/webhooks', 'Webhooks'],
  ['/v1/me', 'Conta'],
];

const SUCESSO: Record<string, Record<string, string>> = {
  'POST /v1/resources': { 201: 'Recurso criado', 200: 'Repetição com a mesma Idempotency-Key (header Idempotent-Replayed: true)' },
  'DELETE /v1/resources/:id': { 204: 'Recurso desativado' },
  'PUT /v1/resources/:id/hours': { 200: 'Expediente semanal substituído' },
  'POST /v1/resources/:id/exceptions': { 201: 'Exceção criada (dia fechado ou horário especial)' },
  'DELETE /v1/resources/:id/exceptions/:exceptionId': { 204: 'Exceção removida' },
  'POST /v1/holidays': { 201: 'Feriado do cliente criado' },
  'DELETE /v1/holidays/:id': { 204: 'Feriado removido' },
  'POST /v1/bookings': { 201: 'Reserva confirmada', 200: 'Repetição com a mesma Idempotency-Key (header Idempotent-Replayed: true)' },
  'PATCH /v1/bookings/:id': { 200: 'Reserva movida' },
  'POST /v1/bookings/:id/cancel': { 200: 'Reserva cancelada (idempotente: cancelar de novo devolve 200)' },
  'POST /v1/webhooks': { 201: 'Webhook criado (secret whsec_ só nesta resposta)' },
  'DELETE /v1/webhooks/:id': { 204: 'Webhook desativado' },
};

const ERROS: Record<string, string> = {
  400: 'Requisição inválida (`invalid_request`, com `errors` por campo)',
  401: 'Sem chave ou chave inválida (`unauthorized`)',
  403: 'A chave não tem o escopo exigido (`forbidden`, com `requiredScope`)',
  404: 'Não existe ou é de outro cliente',
  409: 'Conflito: horário ocupado (`slot_unavailable`) ou `external_ref` repetido',
  422: 'Regra violada (ver `code`: `outside_hours`, `overlapping_intervals`, `idempotency_key_reused`…)',
};

const PROBLEMA = {
  type: 'object',
  properties: {
    type: { type: 'string' },
    title: { type: 'string' },
    status: { type: 'integer' },
    code: { type: 'string' },
    detail: { type: 'string' },
    error: {
      type: 'object',
      description: 'Compatibilidade com os adaptadores do Torque e da ZenFisio',
      properties: { code: { type: 'string' }, message: { type: 'string' } },
    },
  },
  required: ['status', 'code', 'detail'],
};

/** OpenAPI 3.1 gerado dos schemas zod das rotas: GET /openapi.json e Swagger UI em /docs. */
async function registerOpenApi(app: FastifyInstance): Promise<void> {
  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'agenda-api',
        version: '0.1.0',
        description:
          'API de agenda multi-cliente: recursos com expediente, feriados nacionais/estaduais, disponibilidade, ' +
          'reservas sem sobreposição (capacidade por recurso), webhooks assinados e lembretes.',
      },
      components: {
        securitySchemes: {
          chave: { type: 'http', scheme: 'bearer', description: 'Chave de API `ag_…` (em desenvolvimento: `ag_dev_matheus_123`).' },
        },
      },
      security: [{ chave: [] }],
      tags: [...new Set(TAGS.map(([, tag]) => tag))].map((name) => ({ name })),
    },
    transform: (entrada) => {
      const gerado = jsonSchemaTransform(entrada) as { schema?: Record<string, unknown>; url: string };
      const url = gerado.url;
      const schema: Record<string, unknown> = { ...(gerado.schema ?? {}) };
      const tag = TAGS.find(([prefixo]) => url.startsWith(prefixo))?.[1];
      if (tag) schema['tags'] = [tag];
      const metodo = String(entrada.route.method);
      if (url === '/health') {
        schema['security'] = [];
      } else if (url.startsWith('/v1/') && !schema['response']) {
        const sucesso = SUCESSO[`${metodo} ${url}`] ?? { 200: 'OK' };
        const respostas: Record<string, unknown> = {};
        for (const [status, descricao] of Object.entries(sucesso)) {
          respostas[status] = status === '204' ? { description: descricao, type: 'null' } : { description: descricao, type: 'object' };
        }
        for (const [status, descricao] of Object.entries(ERROS)) {
          respostas[status] = { description: descricao, content: { 'application/problem+json': { schema: PROBLEMA } } };
        }
        schema['response'] = respostas;
      }
      if (metodo === 'POST' && (url === '/v1/resources' || url === '/v1/bookings')) {
        const headers = (schema['headers'] as Record<string, unknown> | undefined) ?? { type: 'object', properties: {} };
        const props = (headers['properties'] as Record<string, unknown> | undefined) ?? {};
        props['idempotency-key'] = {
          type: 'string',
          maxLength: 200,
          description: 'Opcional. Mesma chave + mesmo corpo devolve o mesmo resultado; corpo diferente → 422 idempotency_key_reused.',
        };
        schema['headers'] = { ...headers, properties: props };
      }
      return { schema, url };
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());
}
