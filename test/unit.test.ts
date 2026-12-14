import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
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
