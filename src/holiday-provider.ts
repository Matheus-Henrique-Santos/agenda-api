/**
 * Fonte externa de feriados por recurso (`holiday_calendar`). Sem driver (padrão), a agenda usa só os
 * feriados embutidos (nacionais, estaduais e do cliente). Com HOLIDAY_DRIVER=calendario-api, o recurso
 * com `holiday_calendar` pega os dias fechados no calendario-api: `national`, `banking` (ANBIMA: Carnaval
 * e Corpus Christi fecham) ou `ca:<id>` (calendário próprio, ex.: municipal ou da empresa).
 */

import type { Config } from './config.js';

export const HOLIDAY_CALENDAR = /^(national|banking|ca:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export interface RemoteHoliday {
  date: string;
  name: string;
  kind: string;
  closed: boolean;
}

export interface HolidayProvider {
  readonly name: string;
  /** Feriados do ano no calendário (com a UF do recurso em national/banking). Falha lança HolidayProviderError. */
  holidays(calendar: string, uf: string | null, year: number): Promise<RemoteHoliday[]>;
}

export class HolidayProviderError extends Error {
  constructor(
    message: string,
    /** O calendário não existe no serviço (404 calendar_not_found): erro do cadastro, não da rede. */
    readonly notFound = false,
  ) {
    super(message);
  }
}

export interface CalendarioApiOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  /** Por quanto tempo uma resposta vale sem revalidar (depois revalida com If-None-Match). */
  cacheSeconds?: number;
  /** Por quanto tempo uma falha vale sem tentar de novo, para o serviço fora não custar o timeout a cada pedido. */
  failureSeconds?: number;
  fetch?: typeof fetch;
  now?: () => number;
}

interface Entrada {
  etag: string | null;
  data: RemoteHoliday[];
  validoAte: number;
}

/** Teto de entradas do cache (calendário × UF × ano): acima disso a mais antiga sai. */
const MAX_ENTRADAS = 2000;

export class CalendarioApiProvider implements HolidayProvider {
  readonly name = 'calendario-api';
  private readonly base: string;
  private readonly cache = new Map<string, Entrada>();
  private readonly falhas = new Map<string, { erro: HolidayProviderError; ate: number }>();
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly opcoes: CalendarioApiOptions) {
    this.base = opcoes.baseUrl.replace(/\/+$/, '');
    this.fetchFn = opcoes.fetch ?? fetch;
    this.now = opcoes.now ?? Date.now;
  }

  async holidays(calendar: string, uf: string | null, year: number): Promise<RemoteHoliday[]> {
    if (!HOLIDAY_CALENDAR.test(calendar)) throw new HolidayProviderError(`holiday_calendar inválido: ${calendar}`);
    const params = new URLSearchParams({ year: String(year) });
    if (calendar.startsWith('ca:')) {
      // Calendário próprio já tem base e UF próprias; o serviço recusa uf junto com id.
      params.set('calendar', calendar.slice(3));
    } else {
      params.set('calendar', calendar);
      if (uf) params.set('uf', uf);
    }
    const chave = params.toString();
    const guardada = this.cache.get(chave);
    if (guardada && guardada.validoAte > this.now()) return guardada.data;
    const falha = this.falhas.get(chave);
    if (falha && falha.ate > this.now()) throw falha.erro;
    this.falhas.delete(chave);
    try {
      return await this.buscar(calendar, chave, guardada);
    } catch (erro) {
      // "Não existe" não fica guardado: o calendário pode ser criado lá em seguida.
      if (erro instanceof HolidayProviderError && !erro.notFound) {
        const espera = this.now() + (this.opcoes.failureSeconds ?? 15) * 1000;
        // O último calendário lido vale mais que os feriados embutidos: uma falha não abre o Carnaval do banco.
        // Com cacheSeconds 0, quem instalou pediu para não usar resposta antiga.
        if (guardada && this.opcoes.cacheSeconds !== 0) {
          guardada.validoAte = espera;
          return guardada.data;
        }
        if (this.falhas.size >= MAX_ENTRADAS) this.falhas.delete(this.falhas.keys().next().value!);
        this.falhas.set(chave, { erro, ate: espera });
      }
      throw erro;
    }
  }

  private async buscar(calendar: string, chave: string, guardada: Entrada | undefined): Promise<RemoteHoliday[]> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.opcoes.apiKey}`, accept: 'application/json' };
    if (guardada?.etag) headers['if-none-match'] = guardada.etag;
    let resposta: Response;
    try {
      resposta = await this.fetchFn(`${this.base}/v1/holidays?${chave}`, {
        headers,
        signal: AbortSignal.timeout(this.opcoes.timeoutMs ?? 2000),
      });
    } catch (erro) {
      throw new HolidayProviderError(`calendario-api fora do ar: ${(erro as Error).message}`);
    }
    const validoAte = this.now() + (this.opcoes.cacheSeconds ?? 300) * 1000;
    if (resposta.status === 304 && guardada) {
      guardada.validoAte = validoAte;
      return guardada.data;
    }
    if (resposta.status === 404) throw new HolidayProviderError(`calendário ${calendar} não existe no calendario-api`, true);
    if (!resposta.ok) throw new HolidayProviderError(`calendario-api respondeu ${resposta.status}`);
    const corpo = (await resposta.json().catch(() => null)) as { holidays?: unknown } | null;
    if (!corpo || !Array.isArray(corpo.holidays)) throw new HolidayProviderError('calendario-api: resposta sem "holidays"');
    const data = corpo.holidays.filter(ehFeriado).map(({ date, name, kind, closed }) => ({ date, name, kind, closed }));
    if (this.cache.size >= MAX_ENTRADAS && !guardada) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(chave, { etag: resposta.headers.get('etag'), data, validoAte });
    return data;
  }
}

function ehFeriado(h: unknown): h is RemoteHoliday {
  const x = h as Partial<RemoteHoliday> | null;
  return (
    !!x &&
    typeof x.date === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(x.date) &&
    typeof x.name === 'string' &&
    typeof x.kind === 'string' &&
    typeof x.closed === 'boolean'
  );
}

/**
 * Dias que fecham o recurso num calendário do serviço: `closed: true` sempre; ponto facultativo
 * (`kind: optional`, aberto no calendário nacional) só com closed_on_optional_holidays, como nos
 * feriados embutidos. `banking_no_business` (24/12 e 31/12) segue o `closed` do serviço.
 */
export function closedDatesFrom(lista: RemoteHoliday[], fechaFacultativo: boolean): string[] {
  return lista.filter((h) => h.closed || (fechaFacultativo && h.kind === 'optional')).map((h) => h.date);
}

/** Driver configurado: null com HOLIDAY_DRIVER=none (holiday_calendar não é aceito). */
export function createHolidayProvider(config: Config): HolidayProvider | null {
  if (config.HOLIDAY_DRIVER !== 'calendario-api') return null;
  return new CalendarioApiProvider({
    baseUrl: config.CALENDARIO_API_URL!,
    apiKey: config.CALENDARIO_API_KEY!,
    timeoutMs: config.CALENDARIO_API_TIMEOUT_MS,
    cacheSeconds: config.CALENDARIO_API_CACHE_SECONDS,
  });
}
