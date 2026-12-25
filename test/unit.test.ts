import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { CalendarioApiProvider, closedDatesFrom, HolidayProviderError } from '../src/holiday-provider.js';
import { canonicalJson, fingerprint, readIdempotencyKey } from '../src/idempotency.js';
import { DEV_KEY, generateKey, isKeyFormat, keyPrefix, parseScopes } from '../src/keys.js';
import { problemBody, ProblemError } from '../src/problem.js';
import { isPrivateAddress } from '../src/netguard.js';
import { backoffSeconds, generateSecret, sign, webhooksAllowPrivate } from '../src/webhooks.js';
import { findIntervalProblem, formatClock, isCalendarDate, isIanaTimeZone, parseClock } from '../src/time.js';

describe('chaves de API', () => {
  it('gera ag_live_ no formato aceito e nunca expõe a chave inteira no prefixo', () => {
    const chave = generateKey();
    expect(isKeyFormat(chave)).toBe(true);
    expect(keyPrefix(chave)).toBe('ag_live_');
    expect(keyPrefix(DEV_KEY)).toBe('ag_dev_');
    expect(isKeyFormat('df_live_abcdefghijkl')).toBe(false);
    expect(isKeyFormat('ag_curta')).toBe(false);
  });

  it('escopos válidos sem repetição; desconhecido falha', () => {
    expect(parseScopes('resources:read, resources:read,bookings:write')).toEqual(['resources:read', 'bookings:write']);
    expect(() => parseScopes('files:read')).toThrow(/escopo desconhecido/);
    expect(() => parseScopes(' , ')).toThrow(/ao menos um/);
  });
});

describe('horários e datas', () => {
  it('HH:MM de 00:00 a 24:00', () => {
    expect(parseClock('08:30')).toBe(510);
    expect(parseClock('24:00')).toBe(1440);
    expect(parseClock('24:01')).toBeNull();
    expect(parseClock('8:30')).toBeNull();
    expect(parseClock('12:60')).toBeNull();
    expect(formatClock(1440)).toBe('24:00');
    expect(formatClock(65)).toBe('01:05');
  });

  it('encostar não é sobrepor; sobrepor e intervalo invertido são acusados', () => {
    const t = (a: string, b: string) => ({ start: parseClock(a)!, end: parseClock(b)! });
    expect(findIntervalProblem([t('13:00', '18:00'), t('08:00', '12:00'), t('12:00', '13:00')])).toBeNull();
    expect(findIntervalProblem([t('08:00', '12:00'), t('11:30', '14:00')])).toMatchObject({ kind: 'overlap' });
    expect(findIntervalProblem([t('08:00', '18:00'), t('09:00', '10:00')])).toMatchObject({ kind: 'overlap' });
    expect(findIntervalProblem([t('10:00', '10:00')])).toEqual({ kind: 'empty', index: 0 });
    expect(findIntervalProblem([t('18:00', '08:00')])).toEqual({ kind: 'empty', index: 0 });
  });

  it('data de calendário e fuso IANA', () => {
    expect(isCalendarDate('2028-02-29')).toBe(true);
    expect(isCalendarDate('2027-02-29')).toBe(false);
    expect(isCalendarDate('2026-13-01')).toBe(false);
    expect(isIanaTimeZone('America/Sao_Paulo')).toBe(true);
    expect(isIanaTimeZone('America/Manaus')).toBe(true);
    expect(isIanaTimeZone('UTC')).toBe(true);
    expect(isIanaTimeZone('-03:00')).toBe(false);
    expect(isIanaTimeZone('America/Atlantida')).toBe(false);
  });
});

describe('idempotência', () => {
  it('a impressão digital não depende da ordem das chaves, mas depende do conteúdo e da rota', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } })).toBe('{"a":{"c":null,"d":[1,{"x":1,"y":2}]},"b":1}');
    expect(fingerprint('POST /v1/resources', { name: 'Box 1', capacity: 1 })).toBe(fingerprint('POST /v1/resources', { capacity: 1, name: 'Box 1' }));
    expect(fingerprint('POST /v1/resources', { name: 'Box 1' })).not.toBe(fingerprint('POST /v1/resources', { name: 'Box 2' }));
    expect(fingerprint('POST /v1/resources', { name: 'Box 1' })).not.toBe(fingerprint('POST /v1/bookings', { name: 'Box 1' }));
  });

  it('aceita as chaves usadas pelos adaptadores e recusa vazias, longas ou com espaço', () => {
    expect(readIdempotencyKey('torque-1-bay-2')).toBe('torque-1-bay-2');
    expect(readIdempotencyKey('controlador_agendas:professional:9b2f6a1e')).toBe('controlador_agendas:professional:9b2f6a1e');
    expect(readIdempotencyKey(undefined)).toBeUndefined();
    for (const ruim of ['', 'com espaço', 'x'.repeat(201), 'ação']) {
      expect(() => readIdempotencyKey(ruim)).toThrow(ProblemError);
    }
  });
});

describe('configuração e erros', () => {
  it('recusa DEV_SEED em produção', () => {
    expect(() => loadConfig({ DATABASE_URL: 'postgres://x', APP_ENV: 'production', DEV_SEED: 'true' })).toThrow(/DEV_SEED=true é recusado/);
    expect(loadConfig({ DATABASE_URL: 'postgres://x', APP_ENV: 'local', DEV_SEED: 'true' }).DEV_SEED).toBe(true);
    expect(loadConfig({ DATABASE_URL: 'postgres://x' }).PORT).toBe(8110);
  });

  it('problem+json leva o campo de compatibilidade error {code, message}', () => {
    const corpo = problemBody(new ProblemError(409, 'slot_unavailable', 'Horário ocupado.'));
    expect(corpo).toMatchObject({ status: 409, code: 'slot_unavailable', detail: 'Horário ocupado.', error: { code: 'slot_unavailable', message: 'Horário ocupado.' } });
  });
});

describe('webhooks', () => {
  it('assinatura no formato que o Torque confere: t=<unix>,v1=<HMAC-SHA256 de "t.corpo">', () => {
    // Vetor calculado fora do Node (hmac do Python) — mesmo cálculo do hash_hmac do PHP.
    expect(sign('whsec_teste', '{"id":"x"}', 1_700_000_000)).toBe(
      't=1700000000,v1=d45fc8b3097e0ec7fb0469e97dccf036ac8da92df34a6d12c56a9eb1e7a34174',
    );
  });

  it('backoff dobra a cada falha com teto de 6 h; segredo whsec_', () => {
    expect([1, 2, 3, 4].map(backoffSeconds)).toEqual([30, 60, 120, 240]);
    expect(backoffSeconds(20)).toBe(6 * 3600);
    expect(generateSecret()).toMatch(/^whsec_[A-Za-z0-9_-]{32}$/);
  });

  it('rede privada só fora de produção, salvo configuração explícita', () => {
    expect(webhooksAllowPrivate({ APP_ENV: 'local', WEBHOOKS_ALLOW_PRIVATE: undefined })).toBe(true);
    expect(webhooksAllowPrivate({ APP_ENV: 'production', WEBHOOKS_ALLOW_PRIVATE: undefined })).toBe(false);
    expect(webhooksAllowPrivate({ APP_ENV: 'production', WEBHOOKS_ALLOW_PRIVATE: true })).toBe(true);
    expect(isPrivateAddress('169.254.169.254')).toBe(true);
    expect(isPrivateAddress('::ffff:10.0.0.1')).toBe(true);
    expect(isPrivateAddress('8.8.8.8')).toBe(false);
  });
});

describe('CalendarioApiProvider (contrato do GET /v1/holidays do calendario-api)', () => {
  const corpo = {
    calendar: 'banking',
    year: 2027,
    holidays: [
      { date: '2027-02-08', weekday: 'segunda-feira', name: 'Carnaval (segunda-feira)', kind: 'banking', closed: true },
      { date: '2027-12-24', weekday: 'sexta-feira', name: 'Véspera de Natal', kind: 'banking_no_business', closed: false },
      { date: 'lixo', name: 1 },
    ],
  };
  function servidorFalso(respostas: Array<() => Response>) {
    const pedidos: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchFalso = (async (url: string, init: RequestInit) => {
      pedidos.push({ url, headers: init.headers as Record<string, string> });
      const proxima = respostas.shift();
      if (!proxima) throw new Error('sem resposta');
      return proxima();
    }) as unknown as typeof fetch;
    return { pedidos, fetchFalso };
  }
  const json = (b: unknown, etag = '"v1"') => () => new Response(JSON.stringify(b), { status: 200, headers: { etag, 'content-type': 'application/json' } });

  it('monta a consulta (uf só em national/banking), filtra itens inválidos e manda a chave', async () => {
    const { pedidos, fetchFalso } = servidorFalso([json(corpo), json({ holidays: [] })]);
    const p = new CalendarioApiProvider({ baseUrl: 'http://cal:8150/', apiKey: 'ca_x', fetch: fetchFalso });
    const lista = await p.holidays('banking', 'SP', 2027);
    expect(lista).toEqual([
      { date: '2027-02-08', name: 'Carnaval (segunda-feira)', kind: 'banking', closed: true },
      { date: '2027-12-24', name: 'Véspera de Natal', kind: 'banking_no_business', closed: false },
    ]);
    expect(pedidos[0]!.url).toBe('http://cal:8150/v1/holidays?year=2027&calendar=banking&uf=SP');
    expect(pedidos[0]!.headers['authorization']).toBe('Bearer ca_x');
    await p.holidays('ca:0b9c6a5e-3f1d-4c2a-9e8b-7a6d5c4b3a21', 'SP', 2027);
    expect(pedidos[1]!.url).toBe('http://cal:8150/v1/holidays?year=2027&calendar=0b9c6a5e-3f1d-4c2a-9e8b-7a6d5c4b3a21');
  });

  it('cache: dentro do prazo não chama; depois revalida com If-None-Match e 304 reaproveita', async () => {
    let agora = 0;
    const { pedidos, fetchFalso } = servidorFalso([json(corpo, '"e1"'), () => new Response(null, { status: 304 })]);
    const p = new CalendarioApiProvider({ baseUrl: 'http://cal', apiKey: 'k', cacheSeconds: 60, fetch: fetchFalso, now: () => agora });
    const primeira = await p.holidays('banking', null, 2027);
    agora = 59_000;
    expect(await p.holidays('banking', null, 2027)).toBe(primeira);
    expect(pedidos).toHaveLength(1);
    agora = 61_000;
    expect(await p.holidays('banking', null, 2027)).toEqual(primeira);
    expect(pedidos).toHaveLength(2);
    expect(pedidos[1]!.headers['if-none-match']).toBe('"e1"');
  });

  it('404 vira notFound; rede, 5xx e corpo inválido viram HolidayProviderError', async () => {
    const { fetchFalso } = servidorFalso([
      () => new Response('{}', { status: 404 }),
      () => new Response('{}', { status: 503 }),
      () => new Response('{"data":[]}', { status: 200 }),
    ]);
    const p = new CalendarioApiProvider({ baseUrl: 'http://cal', apiKey: 'k', fetch: fetchFalso });
    await expect(p.holidays('ca:0b9c6a5e-3f1d-4c2a-9e8b-7a6d5c4b3a21', null, 2027)).rejects.toMatchObject({ notFound: true });
    await expect(p.holidays('banking', null, 2027)).rejects.toMatchObject({ notFound: false, message: /503/ });
    await expect(p.holidays('banking', null, 2028)).rejects.toThrow(/sem "holidays"/);
    await expect(p.holidays('banking', null, 2029)).rejects.toBeInstanceOf(HolidayProviderError);
    await expect(p.holidays('bancario', null, 2027)).rejects.toThrow(/inválido/);
  });

  it('falha fica guardada por alguns segundos: serviço fora não custa o timeout a cada pedido; 404 não fica', async () => {
    let agora = 0;
    const { pedidos, fetchFalso } = servidorFalso([
      () => new Response('{}', { status: 503 }),
      json(corpo),
      () => new Response('{}', { status: 404 }),
      json(corpo),
    ]);
    const p = new CalendarioApiProvider({ baseUrl: 'http://cal', apiKey: 'k', failureSeconds: 15, fetch: fetchFalso, now: () => agora });
    await expect(p.holidays('banking', null, 2027)).rejects.toThrow(/503/);
    agora = 14_000;
    await expect(p.holidays('banking', null, 2027)).rejects.toThrow(/503/);
    expect(pedidos).toHaveLength(1);
    agora = 16_000;
    expect(await p.holidays('banking', null, 2027)).toHaveLength(2);
    const proprio = 'ca:0b9c6a5e-3f1d-4c2a-9e8b-7a6d5c4b3a21';
    await expect(p.holidays(proprio, null, 2027)).rejects.toMatchObject({ notFound: true });
    expect(await p.holidays(proprio, null, 2027)).toHaveLength(2);
  });

  it('serviço fora com calendário já lido: segue valendo o último, e volta a conferir depois da espera', async () => {
    let agora = 0;
    const { pedidos, fetchFalso } = servidorFalso([json(corpo), () => new Response('{}', { status: 503 }), json({ holidays: [] })]);
    const p = new CalendarioApiProvider({ baseUrl: 'http://cal', apiKey: 'k', cacheSeconds: 60, failureSeconds: 15, fetch: fetchFalso, now: () => agora });
    const lida = await p.holidays('banking', null, 2027);
    agora = 61_000;
    expect(await p.holidays('banking', null, 2027)).toEqual(lida);
    agora = 70_000;
    expect(await p.holidays('banking', null, 2027)).toEqual(lida);
    expect(pedidos).toHaveLength(2);
    agora = 77_000;
    expect(await p.holidays('banking', null, 2027)).toEqual([]);

    // Cache desligado: resposta antiga não vale, a falha aparece e a agenda usa os feriados embutidos.
    const semCache = servidorFalso([json(corpo), () => new Response('{}', { status: 503 })]);
    const q = new CalendarioApiProvider({ baseUrl: 'http://cal', apiKey: 'k', cacheSeconds: 0, fetch: semCache.fetchFalso, now: () => agora });
    await q.holidays('banking', null, 2027);
    await expect(q.holidays('banking', null, 2027)).rejects.toThrow(/503/);
  });

  it('dias fechados: closed sempre; facultativo só com closed_on_optional_holidays', () => {
    const lista = [
      { date: '2027-02-08', name: 'Carnaval', kind: 'optional', closed: false },
      { date: '2027-04-21', name: 'Tiradentes', kind: 'national', closed: true },
      { date: '2027-12-24', name: 'Véspera', kind: 'banking_no_business', closed: false },
    ];
    expect(closedDatesFrom(lista, false)).toEqual(['2027-04-21']);
    expect(closedDatesFrom(lista, true)).toEqual(['2027-02-08', '2027-04-21']);
  });

  it('config: driver calendario-api exige URL e chave', () => {
    const base = { DATABASE_URL: 'postgres://x', APP_ENV: 'test' };
    expect(loadConfig(base).HOLIDAY_DRIVER).toBe('none');
    // O compose passa as variáveis vazias quando o .env não as define.
    expect(loadConfig({ ...base, HOLIDAY_DRIVER: 'none', CALENDARIO_API_URL: '', CALENDARIO_API_KEY: '' }).CALENDARIO_API_URL).toBeUndefined();
    expect(() => loadConfig({ ...base, HOLIDAY_DRIVER: 'calendario-api', CALENDARIO_API_URL: '', CALENDARIO_API_KEY: '' })).toThrow(/exige/);
    expect(() => loadConfig({ ...base, HOLIDAY_DRIVER: 'calendario-api' })).toThrow(/CALENDARIO_API_URL/);
    const ok = loadConfig({ ...base, HOLIDAY_DRIVER: 'calendario-api', CALENDARIO_API_URL: 'http://cal:8150', CALENDARIO_API_KEY: 'ca_x' });
    expect(ok.CALENDARIO_API_TIMEOUT_MS).toBe(2000);
    expect(() => loadConfig({ ...base, HOLIDAY_DRIVER: 'calendario-api', CALENDARIO_API_URL: 'ftp://cal', CALENDARIO_API_KEY: 'k' })).toThrow();
  });
});

describe('rastreio e endereço das métricas', () => {
  it('parseTraceparent: só o bit sampled, versões futuras com campos extras, rejeita o resto', async () => {
    const { parseTraceparent, childSpan, formatTraceparent } = await import('../src/tracing.js');
    const t = '4bf92f3577b34da6a3ce929d0e0e4736';
    const s = '00f067aa0ba902b7';
    expect(parseTraceparent(`00-${t}-${s}-01`)).toEqual({ traceId: t, spanId: s, sampled: true });
    expect(parseTraceparent(`00-${t}-${s}-fe`)).toEqual({ traceId: t, spanId: s, sampled: false });
    expect(parseTraceparent(`01-${t}-${s}-03-futuro`)).toEqual({ traceId: t, spanId: s, sampled: true });
    for (const invalido of [`00-${t}-${s}-01-x`, `ff-${t}-${s}-01`, `00-${t}-${s}`, `00-${t.slice(1)}-${s}-01`, 'x'.repeat(600), 42, null]) {
      expect(parseTraceparent(invalido)).toBeNull();
    }
    const filho = childSpan(parseTraceparent(`00-${t}-${s}-00`));
    expect(formatTraceparent(filho)).toMatch(new RegExp(`^00-${t}-[0-9a-f]{16}-00$`));
    expect(childSpan(null).sampled).toBe(true);
  });

  it('METRICS_ADDR: [host]:porta; vazio desliga; formato errado recusa a config', async () => {
    const { parseMetricsAddr } = await import('../src/metrics.js');
    expect(parseMetricsAddr(':9464')).toEqual({ host: '0.0.0.0', port: 9464 });
    expect(parseMetricsAddr('127.0.0.1:9464')).toEqual({ host: '127.0.0.1', port: 9464 });
    expect(parseMetricsAddr('[::1]:9464')).toEqual({ host: '::1', port: 9464 });
    for (const errado of ['9464', 'localhost', ':70000', 'a:b:1']) expect(() => parseMetricsAddr(errado)).toThrow(/METRICS_ADDR/);
    expect(loadConfig({ DATABASE_URL: 'postgres://x', METRICS_ADDR: '' }).METRICS_ADDR).toBeUndefined();
    expect(() => loadConfig({ DATABASE_URL: 'postgres://x', METRICS_ADDR: '9464' })).toThrow(/METRICS_ADDR/);
  });
});
