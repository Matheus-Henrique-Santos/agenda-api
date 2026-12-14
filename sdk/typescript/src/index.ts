/**
 * Cliente da agenda-api sem dependências: usa fetch e Web Crypto do runtime (Node 20+, Bun,
 * Deno, edge). Erros da API viram AgendaError com o `code` do problem+json.
 */

export interface Resource {
  id: string;
  name: string;
  external_ref: string | null;
  capacity: number;
  timezone: string;
  uf: string | null;
  slot_minutes: number;
  closed_on_optional_holidays: boolean;
  /** `national`, `banking` ou `ca:<id>` no calendario-api (HOLIDAY_DRIVER=calendario-api); null = feriados embutidos. */
  holiday_calendar: string | null;
  reminder_offsets: number[];
  active: boolean;
  created_at: string;
  updated_at: string;
}

export interface ResourceInput {
  name: string;
  external_ref?: string | null;
  capacity?: number;
  timezone?: string;
  uf?: string | null;
  slot_minutes?: number;
  closed_on_optional_holidays?: boolean;
  holiday_calendar?: 'national' | 'banking' | `ca:${string}` | null;
  reminder_offsets?: number[];
}

/** Intervalo "HH:MM"–"HH:MM" no fuso do recurso. */
export interface Interval {
  start: string;
  end: string;
}

/** Um intervalo de expediente; weekday 0 = domingo … 6 = sábado (vários por dia são permitidos). */
export interface WorkingHours extends Interval {
  weekday: 0 | 1 | 2 | 3 | 4 | 5 | 6;
}

export interface Slot {
  starts_at: string;
  ends_at: string;
}

export interface Booking {
  id: string;
  resource_id: string;
  starts_at: string;
  ends_at: string;
  status: 'confirmed' | 'cancelled';
  external_ref: string | null;
  metadata: Record<string, unknown>;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface BookingInput {
  resource_id: string;
  starts_at: string;
  ends_at: string;
  external_ref?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface Page<T> {
  data: T[];
  next_cursor: string | null;
}

export type WebhookEventName = 'booking.created' | 'booking.moved' | 'booking.cancelled' | 'booking.reminder';

export interface Webhook {
  id: string;
  url: string;
  events: WebhookEventName[];
  active: boolean;
  created_at: string;
}

export interface WebhookDelivery {
  id: string;
  event: WebhookEventName;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  last_status: number | null;
  last_error: string | null;
  next_attempt_at: string | null;
  created_at: string;
  delivered_at: string | null;
}

/** Corpo que a agenda-api envia ao webhook (o mesmo texto que foi assinado). */
export interface WebhookEvent {
  id: string;
  type: WebhookEventName;
  created_at: string;
  data: Pick<Booking, 'id' | 'resource_id' | 'starts_at' | 'ends_at' | 'status' | 'external_ref' | 'metadata'> & {
    reminder_offset_minutes?: number;
  };
}

export interface AgendaOptions {
  /** Chave ag_… criada com `create-client` (ou ag_dev_matheus_123 no ambiente local). */
  apiKey: string;
  /** Padrão: http://localhost:8110 */
  baseUrl?: string;
  /** Tempo máximo de cada requisição (padrão 15 s). */
  timeoutMs?: number;
  /** Para testes ou runtimes sem fetch global. */
  fetch?: typeof fetch;
}

/** Resposta de erro da API (application/problem+json, RFC 9457). */
export class AgendaError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail: string,
    readonly body: Record<string, unknown> = {},
  ) {
    super(`agenda-api ${status} ${code}: ${detail}`);
    this.name = 'AgendaError';
  }

  /** O horário foi ocupado por outra reserva (409 slot_unavailable): ofereça outro horário. */
  get slotUnavailable(): boolean {
    return this.code === 'slot_unavailable';
  }

  /** Vale tentar de novo mais tarde (serviço fora, gateway)? Repita com a MESMA Idempotency-Key. */
  get retryable(): boolean {
    return this.status === 502 || this.status === 503 || this.status === 504 || this.status === 429;
  }
}

type Query = Record<string, string | number | boolean | null | undefined>;

export class Agenda {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: AgendaOptions) {
    if (!options.apiKey) throw new Error('Informe a apiKey da agenda-api.');
    this.baseUrl = (options.baseUrl ?? 'http://localhost:8110').replace(/\/+$/, '');
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  me(): Promise<{ id: string; name: string; scopes: string[] }> {
    return this.request('GET', '/v1/me');
  }

  // ---- recursos ----

  /**
   * Cria o recurso (box, sala, profissional). Com idempotencyKey, repetir o pedido devolve o mesmo
   * recurso (replayed = true) — útil quando a resposta se perde na rede.
   */
  async createResource(input: ResourceInput, idempotencyKey?: string): Promise<{ resource: Resource; replayed: boolean }> {
    const r = await this.send<Resource>('POST', '/v1/resources', input, idempotencyKey);
    return { resource: r.body, replayed: r.replayed };
  }

  getResource(id: string): Promise<Resource> {
    return this.request('GET', `/v1/resources/${encodeURIComponent(id)}`);
  }

  /** Acha o recurso pelo id do sistema de origem (ex.: "torque:bay:3"); null se não existe. */
  async findResourceByExternalRef(externalRef: string): Promise<Resource | null> {
    const pagina = await this.listResources({ external_ref: externalRef, limit: 1 });
    return pagina.data[0] ?? null;
  }

  listResources(query: { external_ref?: string; active?: boolean; limit?: number; cursor?: string } = {}): Promise<Page<Resource>> {
    return this.request('GET', '/v1/resources' + qs(query));
  }

  updateResource(id: string, changes: Partial<ResourceInput>): Promise<Resource> {
    return this.request('PATCH', `/v1/resources/${encodeURIComponent(id)}`, changes);
  }

  async deactivateResource(id: string): Promise<void> {
    await this.request('DELETE', `/v1/resources/${encodeURIComponent(id)}`);
  }

  /** Substitui o expediente semanal inteiro (intervalos sobrepostos no mesmo dia → 422 overlapping_intervals). */
  setHours(resourceId: string, hours: WorkingHours[]): Promise<{ resource_id: string; timezone: string; hours: WorkingHours[] }> {
    return this.request('PUT', `/v1/resources/${encodeURIComponent(resourceId)}/hours`, { hours });
  }

  // ---- disponibilidade e reservas ----

  /** Horários livres para uma duração (minutos), já descontando expediente, feriados e reservas. */
  async availability(resourceId: string, from: string, to: string, durationMinutes: number): Promise<Slot[]> {
    const r = await this.request<{ data: Slot[] }>(
      'GET',
      '/v1/availability' + qs({ resource: resourceId, from, to, duration: durationMinutes }),
    );
    return r.data;
  }

  /**
   * Reserva o horário. Use uma idempotencyKey estável (ex.: "os-123-agendamento") para poder repetir
   * com segurança. Horário ocupado → AgendaError com slotUnavailable; fora do expediente → 422 outside_hours.
   */
  async book(input: BookingInput, idempotencyKey?: string): Promise<{ booking: Booking; replayed: boolean }> {
    const r = await this.send<Booking>('POST', '/v1/bookings', input, idempotencyKey);
    return { booking: r.body, replayed: r.replayed };
  }

  getBooking(id: string): Promise<Booking> {
    return this.request('GET', `/v1/bookings/${encodeURIComponent(id)}`);
  }

  listBookings(
    query: { resource?: string; from?: string; to?: string; external_ref?: string; status?: Booking['status']; limit?: number; cursor?: string } = {},
  ): Promise<Page<Booking>> {
    return this.request('GET', '/v1/bookings' + qs(query));
  }

  /** Move a reserva (mesmas regras de capacidade e expediente; pode trocar de recurso). */
  moveBooking(id: string, changes: Partial<Pick<BookingInput, 'resource_id' | 'starts_at' | 'ends_at' | 'metadata'>>): Promise<Booking> {
    return this.request('PATCH', `/v1/bookings/${encodeURIComponent(id)}`, changes);
  }

  /** Cancela (idempotente: cancelar de novo devolve a reserva já cancelada). */
  cancelBooking(id: string): Promise<Booking> {
    return this.request('POST', `/v1/bookings/${encodeURIComponent(id)}/cancel`);
  }

  // ---- webhooks ----

  /** O segredo (whsec_…) só vem nesta resposta: guarde-o para verificar as entregas. */
  createWebhook(url: string, events?: WebhookEventName[]): Promise<Webhook & { secret: string }> {
    return this.request('POST', '/v1/webhooks', { url, events });
  }

  async listWebhooks(): Promise<Webhook[]> {
    return (await this.request<{ data: Webhook[] }>('GET', '/v1/webhooks')).data;
  }

  async deleteWebhook(id: string): Promise<void> {
    await this.request('DELETE', `/v1/webhooks/${encodeURIComponent(id)}`);
  }

  async listDeliveries(webhookId: string): Promise<WebhookDelivery[]> {
    return (await this.request<{ data: WebhookDelivery[] }>('GET', `/v1/webhooks/${encodeURIComponent(webhookId)}/deliveries`)).data;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    return (await this.send<T>(method, path, body)).body;
  }

  private async send<T>(method: string, path: string, body?: unknown, idempotencyKey?: string): Promise<{ body: T; status: number; replayed: boolean }> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.options.apiKey}`, accept: 'application/json' };
    if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
    let payload: string | undefined;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const resposta = await this.fetchImpl(this.baseUrl + path, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!resposta.ok) {
      const texto = await resposta.text();
      let problema: Record<string, unknown> = {};
      try {
        problema = JSON.parse(texto) as Record<string, unknown>;
      } catch {
        // corpo não-JSON (proxy, HTML de erro): segue com o texto como detalhe
      }
      throw new AgendaError(
        resposta.status,
        typeof problema.code === 'string' ? problema.code : 'http_error',
        typeof problema.detail === 'string' ? problema.detail : texto.slice(0, 300) || resposta.statusText,
        problema,
      );
    }
    const replayed = resposta.headers.get('idempotent-replayed') === 'true';
    if (resposta.status === 204) return { body: undefined as T, status: 204, replayed };
    return { body: (await resposta.json()) as T, status: resposta.status, replayed };
  }
}

function qs(query: Query): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

export class WebhookSignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebhookSignatureError';
  }
}

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Comparação em tempo constante (não revela em que posição a assinatura difere). */
function iguais(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diferenca = 0;
  for (let i = 0; i < a.length; i++) diferenca |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diferenca === 0;
}

/** Assina como o servidor: "t=<unix>,v1=<hex HMAC-SHA256(segredo, `${t}.${corpo}`)>". Útil em testes. */
export async function signWebhook(secret: string, rawBody: string, timestamp: number): Promise<string> {
  const chave = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const assinatura = await crypto.subtle.sign('HMAC', chave, encoder.encode(`${timestamp}.${rawBody}`));
  return `t=${timestamp},v1=${hex(assinatura)}`;
}

/**
 * Confere o cabeçalho X-Agenda-Signature contra o corpo CRU recebido (não o JSON re-serializado)
 * e devolve o evento. Recusa assinatura errada e timestamp fora da tolerância (padrão ±5 min).
 * Entregas podem repetir: deduplique pelo `id` do evento.
 */
export async function verifyWebhook(
  rawBody: string,
  signatureHeader: string | null | undefined,
  secret: string,
  { toleranceSeconds = 300, now = () => Date.now() }: { toleranceSeconds?: number; now?: () => number } = {},
): Promise<WebhookEvent> {
  if (!signatureHeader) throw new WebhookSignatureError('Cabeçalho X-Agenda-Signature ausente.');
  const partes = new Map(
    signatureHeader.split(',').map((p) => {
      const i = p.indexOf('=');
      return [p.slice(0, i).trim(), p.slice(i + 1).trim()] as const;
    }),
  );
  const t = Number(partes.get('t'));
  const v1 = partes.get('v1');
  if (!Number.isInteger(t) || !v1) throw new WebhookSignatureError('Cabeçalho X-Agenda-Signature malformado.');
  if (Math.abs(Math.floor(now() / 1000) - t) > toleranceSeconds) {
    throw new WebhookSignatureError('Assinatura fora da janela de tempo aceita.');
  }
  const esperado = (await signWebhook(secret, rawBody, t)).split('v1=')[1]!;
  if (!iguais(esperado, v1.toLowerCase())) throw new WebhookSignatureError('Assinatura não confere.');
  return JSON.parse(rawBody) as WebhookEvent;
}
