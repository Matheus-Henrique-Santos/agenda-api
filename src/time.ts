/** Horários do expediente: "HH:MM" de 00:00 a 24:00, guardados como minutos desde a meia-noite. */

export interface Interval {
  start: number;
  end: number;
}

const HORA = /^(?:([01]\d|2[0-3]):([0-5]\d)|24:00)$/;
const DATA = /^(\d{4})-(\d{2})-(\d{2})$/;

export function parseClock(texto: string): number | null {
  const m = HORA.exec(texto);
  if (!m) return null;
  if (texto === '24:00') return 24 * 60;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function formatClock(minutos: number): string {
  const h = Math.floor(minutos / 60);
  const m = minutos % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** Data de calendário válida (rejeita 2026-02-30). */
export function isCalendarDate(texto: string): boolean {
  const m = DATA.exec(texto);
  if (!m) return false;
  const [ano, mes, dia] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(Date.UTC(ano, mes - 1, dia));
  return d.getUTCFullYear() === ano && d.getUTCMonth() === mes - 1 && d.getUTCDate() === dia;
}

/** Instante (ano em UTC) que a agenda aceita: fora disso o PostgreSQL ou o cálculo de feriados recusaria com um 500. */
export function isSupportedInstant(instante: Date): boolean {
  const ano = instante.getUTCFullYear();
  return ano >= 1900 && ano <= 2200;
}

/** Fuso IANA ("America/Sao_Paulo", "UTC"); deslocamentos soltos como "-03:00" não valem. */
export function isIanaTimeZone(fuso: string): boolean {
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(fuso) || fuso.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: fuso });
    return true;
  } catch {
    return false;
  }
}

/**
 * Primeiro par de intervalos que se sobrepõem (encostar, 12:00–13:00 e 13:00–14:00, não é sobrepor),
 * ou null. Também acusa intervalo vazio ou invertido.
 */
export function findIntervalProblem(intervalos: Interval[]): { kind: 'empty'; index: number } | { kind: 'overlap'; a: Interval; b: Interval } | null {
  for (const [index, i] of intervalos.entries()) {
    if (i.end <= i.start) return { kind: 'empty', index };
  }
  const ordenados = [...intervalos].sort((x, y) => x.start - y.start || x.end - y.end);
  for (let k = 1; k < ordenados.length; k++) {
    const anterior = ordenados[k - 1]!;
    const atual = ordenados[k]!;
    if (atual.start < anterior.end) return { kind: 'overlap', a: anterior, b: atual };
  }
  return null;
}
