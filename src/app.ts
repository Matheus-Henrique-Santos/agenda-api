import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import type { IncomingMessage } from 'node:http';
import { jsonSchemaTransform, serializerCompiler, validatorCompiler, type ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { createHolidayProvider, type HolidayProvider } from './holiday-provider.js';
import { DEV_KEY } from './keys.js';
import { createMetrics, type Metrics } from './metrics.js';
import { RESPOSTAS, respostaOpenApi } from './openapi-responses.js';
import { problemCodeOf, ProblemError, sendProblem } from './problem.js';
import { availabilityRoutes } from './routes/availability.js';
import { bookingsRoutes } from './routes/bookings.js';
import { healthRoutes } from './routes/health.js';
import { holidaysRoutes } from './routes/holidays.js';
import { meRoutes } from './routes/me.js';
import { resourcesRoutes } from './routes/resources.js';
import { webhooksRoutes } from './routes/webhooks.js';
import { childSpan, logBindings, parseTraceparent, type Trace } from './tracing.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Trecho desta requisição: filho do `traceparent` recebido ou raiz de um rastreio novo. */
    trace: Trace;
  }
}

export interface Deps {
  config: Config;
  db: Db;
  /** Fonte de feriados por recurso; omitido = criada pela config (HOLIDAY_DRIVER), null = desligada. */
  holidays?: HolidayProvider | null;
  /** Relógio da disponibilidade (os testes fixam uma data); padrão: o do sistema. */
  now?: () => Date;
  /** Métricas Prometheus; omitido = um registro próprio deste app (sem as métricas do processo). */
  metrics?: Metrics;
}

/** Operações contadas em agenda_bookings_total, pela rota (modelo) que respondeu. */
const OPERACOES_DE_RESERVA: Record<string, string> = {
  'POST /v1/bookings': 'create',
  'PATCH /v1/bookings/:id': 'update',
  'POST /v1/bookings/:id/cancel': 'cancel',
};

/** O trecho nasce junto com o logger da requisição, para que até a 1ª linha ("incoming request") tenha o trace_id. */
const trechos = new WeakMap<IncomingMessage, Trace>();
function trechoDe(raw: IncomingMessage): Trace {
  let trecho = trechos.get(raw);
  if (!trecho) {
    trecho = childSpan(parseTraceparent(raw.headers.traceparent));
    trechos.set(raw, trecho);
  }
  return trecho;
}

const MAX_PROFUNDIDADE = 100;

/** Confere chaves e valores recebidos, sem recursão: o JSON pode vir com milhares de níveis. */
function problemaNoTexto(raiz: unknown): string | null {
  const pendentes: Array<[valor: unknown, nivel: number]> = [[raiz, 0]];
  for (let atual = pendentes.pop(); atual; atual = pendentes.pop()) {
    const [valor, nivel] = atual;
    if (typeof valor === 'string') {
      if (valor.includes('\0') || !valor.isWellFormed()) return 'A requisição tem um texto com caractere nulo (\\u0000) ou Unicode incompleto.';
    } else if (valor !== null && typeof valor === 'object') {
      if (nivel >= MAX_PROFUNDIDADE) return `O corpo tem mais de ${MAX_PROFUNDIDADE} níveis de aninhamento.`;
      const lista = Array.isArray(valor);
      for (const [chave, item] of Object.entries(valor)) {
        if (!lista) pendentes.push([chave, nivel]);
        pendentes.push([item, nivel + 1]);
      }
    }
  }
  return null;
}

export async function buildApp(
  entrada: Deps,
  opcoes: { logger?: boolean | { stream: NodeJS.WritableStream } } = {},
): Promise<FastifyInstance> {
  const deps: Deps = {
    ...entrada,
    holidays: entrada.holidays !== undefined ? entrada.holidays : createHolidayProvider(entrada.config),
    metrics: entrada.metrics ?? createMetrics({ db: entrada.db }),
  };
  const metricas = deps.metrics!;
  const app = Fastify({
    logger: opcoes.logger
      ? { level: 'info', redact: ['req.headers.authorization'], ...(typeof opcoes.logger === 'object' ? { stream: opcoes.logger.stream } : {}) }
      : false,
    bodyLimit: 64 * 1024,
    childLoggerFactory: (logger, bindings, opcoesDoLog, raw) =>
      logger.child({ ...bindings, ...logBindings(trechoDe(raw as IncomingMessage)) }, opcoesDoLog),
  }).withTypeProvider<ZodTypeProvider>();

  app.decorateRequest('trace', null as unknown as Trace);
  app.addHook('onRequest', async (request) => {
    request.trace = trechoDe(request.raw);
  });

  app.addHook('onResponse', async (request, reply) => {
    const rota = request.routeOptions.url;
    metricas.httpDuration.observe(
      { method: request.method, route: rota ?? 'other', status_code: String(reply.statusCode) },
      reply.elapsedTime / 1000,
    );
    const operacao = rota ? OPERACOES_DE_RESERVA[`${request.method} ${rota}`] : undefined;
    if (operacao) {
      const resultado =
        reply.statusCode < 400
          ? reply.getHeader('idempotent-replayed') === 'true'
            ? 'replayed'
            : (problemCodeOf(reply) ?? 'ok')
          : (problemCodeOf(reply) ?? `http_${reply.statusCode}`);
      metricas.bookings.inc({ operation: operacao, result: resultado });
    }
  });

  // O Fastify aceita text/plain por padrão; aqui só JSON, como o 415 documentado diz.
  app.removeContentTypeParser('text/plain');
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // O PostgreSQL recusa U+0000 e, em jsonb, surrogate solto: sem isto o pedido viraria um 500.
  app.addHook('preValidation', async (request) => {
    for (const parte of [request.body, request.query, request.params]) {
      const problema = problemaNoTexto(parte);
      if (problema) throw new ProblemError(400, 'invalid_request', problema);
    }
  });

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
    // O trace_id acha no log a linha com o erro, sem expor o detalhe a quem chamou.
    return sendProblem(
      reply,
      new ProblemError(500, 'internal_error', 'Erro interno. Tente de novo mais tarde.', { trace_id: request.trace.traceId }),
    );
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

const ERROS: Record<string, string> = {
  400: 'Requisição inválida (`invalid_request`, com `errors` por campo)',
  401: 'Sem chave ou chave inválida (`unauthorized`)',
  403: 'A chave não tem o escopo exigido (`forbidden`, com `requiredScope`)',
  404: 'Não existe ou é de outro cliente',
  409: 'Conflito: horário ocupado (`slot_unavailable`) ou `external_ref` repetido',
  413: 'Corpo acima de 64 KB (`payload_too_large`)',
  415: 'O corpo não é `application/json` (`unsupported_media_type`)',
  422: 'Regra violada (ver `code`: `outside_hours`, `overlapping_intervals`, `idempotency_key_reused`…)',
  500: 'Falha inesperada (`internal_error`); tente de novo mais tarde',
};

/** Só onde o calendário do recurso é conferido no calendario-api. */
const ROTAS_COM_503 = ['POST /v1/resources', 'PATCH /v1/resources/:id'];
const COM_CORPO = ['POST', 'PUT', 'PATCH', 'DELETE'];

const PROBLEMA = {
  type: 'object',
  properties: {
    type: { type: 'string' },
    title: { type: 'string' },
    status: { type: 'integer' },
    code: { type: 'string' },
    detail: { type: 'string' },
    trace_id: { type: 'string', description: 'Só no 500: o `trace_id` da linha de log com o erro' },
    error: {
      type: 'object',
      description: 'Compatibilidade com os adaptadores do Torque e da controlador_agendas',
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
        // Rota nova sem entrada em RESPOSTAS cai no 200 genérico; o teste de contrato acusa.
        const sucesso = RESPOSTAS[`${metodo} ${url}`] ?? { 200: { description: 'OK' } };
        const respostas: Record<string, unknown> = {};
        for (const [status, resposta] of Object.entries(sucesso)) respostas[status] = respostaOpenApi(resposta);
        const erros = { ...ERROS };
        if (!COM_CORPO.includes(metodo)) for (const status of ['413', '415']) delete erros[status];
        if (ROTAS_COM_503.includes(`${metodo} ${url}`)) {
          erros['503'] = 'Não deu para conferir o `holiday_calendar` no calendario-api (`holiday_provider_unavailable`)';
        }
        for (const [status, descricao] of Object.entries(erros)) {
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
