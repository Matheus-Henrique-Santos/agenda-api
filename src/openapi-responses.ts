import { z } from 'zod';
import { WEBHOOK_EVENTS } from './webhooks.js';

/**
 * Formato das respostas de sucesso, só para a documentação (OpenAPI). As rotas não
 * serializam por estes schemas; quem garante que eles batem com o que a API devolve
 * é o teste de contrato, que confere cada resposta 2xx da suíte de integração.
 */

const instante = z.string().describe('ISO-8601 em UTC (ex.: 2026-12-08T13:00:00.000Z)');
const instanteNoFuso = z.string().describe('ISO-8601 com o deslocamento do fuso do recurso (ex.: 2026-12-09T09:00:00-03:00)');
const relogio = z.string().describe('HH:MM');
const cursor = z.string().nullable().describe('Passe em ?cursor= para a próxima página; null na última');

const intervalo = z.strictObject({ start: relogio, end: relogio });

export const Recurso = z.strictObject({
  id: z.string(),
  name: z.string(),
  external_ref: z.string().nullable(),
  capacity: z.number().int(),
  timezone: z.string(),
  uf: z.string().nullable(),
  slot_minutes: z.number().int(),
  closed_on_optional_holidays: z.boolean(),
  holiday_calendar: z.string().nullable().describe('national, banking ou ca:<id> no calendario-api; null = feriados embutidos'),
  reminder_offsets: z.array(z.number().int()).describe('Antecedências do lembrete, em minutos'),
  active: z.boolean(),
  created_at: instante,
  updated_at: instante,
});

const Expediente = z.strictObject({
  resource_id: z.string(),
  timezone: z.string(),
  hours: z.array(z.strictObject({ weekday: z.number().int().describe('0 = domingo … 6 = sábado'), start: relogio, end: relogio })),
});

const Excecao = z.strictObject({
  id: z.string(),
  resource_id: z.string(),
  date: z.string().describe('AAAA-MM-DD'),
  closed: z.boolean(),
  intervals: z.array(intervalo),
  reason: z.string().nullable(),
  created_at: instante,
});

const ExcecaoCriada = Excecao.extend({
  warning: z.string().optional().describe('Só quando o horário especial cai num feriado que fecha o recurso: o dia continua fechado'),
});

const Feriado = z.strictObject({
  id: z.string().optional().describe('Só nos feriados do cliente'),
  date: z.string().describe('AAAA-MM-DD'),
  name: z.string(),
  type: z.enum(['national', 'optional', 'state', 'client']),
  uf: z.string().optional().describe('Só nos estaduais'),
  recurring: z.boolean().optional().describe('Só nos feriados do cliente'),
});

const FeriadoDoCliente = z.strictObject({
  id: z.string(),
  date: z.string(),
  name: z.string(),
  type: z.literal('client'),
  recurring: z.boolean(),
});

const Horario = z.strictObject({ starts_at: instanteNoFuso, ends_at: instanteNoFuso });

export const Reserva = z.strictObject({
  id: z.string(),
  resource_id: z.string(),
  starts_at: instanteNoFuso,
  ends_at: instanteNoFuso,
  status: z.enum(['confirmed', 'cancelled']),
  external_ref: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  cancelled_at: instante.nullable(),
  created_at: instante,
  updated_at: instante,
});

const Webhook = z.strictObject({
  id: z.string(),
  url: z.string(),
  events: z.array(z.enum(WEBHOOK_EVENTS)),
  active: z.boolean(),
  created_at: instante,
});

const WebhookCriado = Webhook.extend({ secret: z.string().describe('whsec_… — exibido só nesta resposta') });

const Entrega = z.strictObject({
  id: z.string(),
  event: z.string(),
  status: z.string(),
  attempts: z.number().int(),
  last_status: z.number().int().nullable(),
  last_error: z.string().nullable(),
  next_attempt_at: instante.nullable(),
  created_at: instante,
  delivered_at: instante.nullable(),
});

const Conta = z.strictObject({ id: z.string(), name: z.string(), scopes: z.array(z.string()) });

const lista = <T extends z.ZodType>(item: T) => z.strictObject({ data: z.array(item) });
const pagina = <T extends z.ZodType>(item: T) => z.strictObject({ data: z.array(item), next_cursor: cursor });

interface Resposta {
  description: string;
  schema?: z.ZodType;
}

const REPETIDA = 'Repetição com a mesma Idempotency-Key (header Idempotent-Replayed: true)';

/** Respostas de sucesso por rota ("MÉTODO /caminho" no formato do Fastify). Sem schema = corpo vazio (204). */
export const RESPOSTAS: Record<string, Record<string, Resposta>> = {
  'GET /v1/me': { 200: { description: 'Cliente dono da chave', schema: Conta } },
  'POST /v1/resources': { 201: { description: 'Recurso criado', schema: Recurso }, 200: { description: REPETIDA, schema: Recurso } },
  'GET /v1/resources': { 200: { description: 'Recursos do cliente (paginado)', schema: pagina(Recurso) } },
  'GET /v1/resources/:id': { 200: { description: 'Recurso', schema: Recurso } },
  'PATCH /v1/resources/:id': { 200: { description: 'Recurso atualizado', schema: Recurso } },
  'DELETE /v1/resources/:id': { 204: { description: 'Recurso desativado' } },
  'GET /v1/resources/:id/hours': { 200: { description: 'Expediente semanal', schema: Expediente } },
  'PUT /v1/resources/:id/hours': { 200: { description: 'Expediente semanal substituído', schema: Expediente } },
  'GET /v1/resources/:id/exceptions': { 200: { description: 'Exceções do recurso', schema: lista(Excecao) } },
  'POST /v1/resources/:id/exceptions': { 201: { description: 'Exceção criada (dia fechado ou horário especial)', schema: ExcecaoCriada } },
  'DELETE /v1/resources/:id/exceptions/:exceptionId': { 204: { description: 'Exceção removida' } },
  'GET /v1/holidays': { 200: { description: 'Feriados nacionais, estaduais (com ?uf) e do cliente no ano', schema: lista(Feriado) } },
  'POST /v1/holidays': { 201: { description: 'Feriado do cliente criado', schema: FeriadoDoCliente } },
  'DELETE /v1/holidays/:id': { 204: { description: 'Feriado removido' } },
  'GET /v1/availability': { 200: { description: 'Horários livres', schema: lista(Horario) } },
  'POST /v1/bookings': { 201: { description: 'Reserva confirmada', schema: Reserva }, 200: { description: REPETIDA, schema: Reserva } },
  'GET /v1/bookings': { 200: { description: 'Reservas (paginado)', schema: pagina(Reserva) } },
  'GET /v1/bookings/:id': { 200: { description: 'Reserva', schema: Reserva } },
  'PATCH /v1/bookings/:id': { 200: { description: 'Reserva movida', schema: Reserva } },
  'POST /v1/bookings/:id/cancel': { 200: { description: 'Reserva cancelada (idempotente: cancelar de novo devolve 200)', schema: Reserva } },
  'POST /v1/webhooks': { 201: { description: 'Webhook criado (secret whsec_ só nesta resposta)', schema: WebhookCriado } },
  'GET /v1/webhooks': { 200: { description: 'Webhooks do cliente (ativos e desativados)', schema: lista(Webhook) } },
  'DELETE /v1/webhooks/:id': { 204: { description: 'Webhook desativado' } },
  'GET /v1/webhooks/:id/deliveries': { 200: { description: 'Últimas 50 entregas', schema: lista(Entrega) } },
};

/** Converte para o formato de resposta do @fastify/swagger (OpenAPI 3.1 / JSON Schema 2020-12). */
export function respostaOpenApi(resposta: Resposta): Record<string, unknown> {
  if (!resposta.schema) return { description: resposta.description };
  const { $schema: _ignorado, ...schema } = z.toJSONSchema(resposta.schema, { target: 'draft-2020-12', io: 'output' }) as Record<string, unknown>;
  return { description: resposta.description, content: { 'application/json': { schema } } };
}
