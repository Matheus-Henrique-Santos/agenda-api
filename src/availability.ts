import { DateTime } from 'luxon';
import type { Interval } from './time.js';

export interface Schedule {
  timezone: string;
  slotMinutes: number;
  capacity: number;
  /**
   * Expediente por dia da semana (0 = domingo … 6 = sábado). Vazio = recurso sem expediente cadastrado:
   * o sistema de origem cuida do horário, então o dia todo vale e feriados não fecham (exceções ainda valem).
   */
  weekly: Map<number, Interval[]>;
  /** Exceções por data local AAAA-MM-DD: [] = fechado; intervalos = horário especial do dia. */
  exceptions: Map<string, Interval[]>;
  /** Datas locais em que o recurso não abre (feriados que valem para ele). */
  closedDates: Set<string>;
  /** Ocupações confirmadas (cada uma consome 1 da capacidade enquanto se sobrepõe ao horário). */
  busy: Array<{ start: DateTime; end: DateTime }>;
}

/** Teto de horários por consulta: protege a API de janelas longas com grade fina (62 dias × 5 min). */
export const MAX_SLOTS = 5000;

export class TooManySlotsError extends Error {
  constructor() {
    super(`mais de ${MAX_SLOTS} horários na janela`);
  }
}

export interface Slot {
  starts_at: string;
  ends_at: string;
}

const DIA_TODO: Interval[] = [{ start: 0, end: 24 * 60 }];

/** Intervalos em que o recurso abre no dia local `dia` (meia-noite no fuso do recurso). */
export function intervalsOn(agenda: Schedule, dia: DateTime): Interval[] {
  const data = dia.toISODate()!;
  const excecao = agenda.exceptions.get(data);
  if (agenda.weekly.size === 0) return excecao ?? DIA_TODO;
  if (agenda.closedDates.has(data)) return [];
  return excecao ?? agenda.weekly.get(dia.weekday % 7) ?? [];
}

/**
 * Maior número de ocupações simultâneas dentro de [inicio, fim). Com capacidade 2, 09–10 e 10–11 não
 * lotam 09–11: nunca há duas ao mesmo tempo (encostar não é sobrepor).
 */
export function maxConcurrent(busy: Array<{ start: DateTime; end: DateTime }>, inicio: DateTime, fim: DateTime): number {
  const marcos: Array<[number, number]> = [];
  for (const b of busy) {
    if (b.start >= fim || b.end <= inicio) continue;
    marcos.push([Math.max(b.start.toMillis(), inicio.toMillis()), 1], [Math.min(b.end.toMillis(), fim.toMillis()), -1]);
  }
  // No mesmo instante, quem termina sai antes de quem começa.
  marcos.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let agora = 0;
  let maior = 0;
  for (const [, delta] of marcos) {
    agora += delta;
    maior = Math.max(maior, agora);
  }
  return maior;
}

/** Minutos desde a meia-noite local (com fração de segundos). */
const minutoDoDia = (t: DateTime) => t.hour * 60 + t.minute + t.second / 60 + t.millisecond / 60_000;

/**
 * A reserva [inicio, fim) cabe inteira num intervalo de abertura de um único dia local do recurso
 * (terminar às 24:00 vale). Recurso sem expediente aceita qualquer horário, salvo exceção na data.
 */
export function fitsSchedule(agenda: Schedule, inicio: DateTime, fim: DateTime): boolean {
  const a = inicio.setZone(agenda.timezone);
  const b = fim.setZone(agenda.timezone);
  const dia = a.startOf('day');
  const ultimoDia = b.minus({ milliseconds: 1 }).startOf('day');
  if (agenda.weekly.size === 0 && !agenda.exceptions.has(dia.toISODate()!) && !agenda.exceptions.has(ultimoDia.toISODate()!)) {
    return true;
  }
  return intervalsOn(agenda, dia).some((i) => fitsInterval(i, dia, a, b));
}

/** O período local [a, b) cabe no intervalo de abertura do dia, medido no relógio do fuso (24:00 = fim do dia). */
function fitsInterval(intervalo: Interval, dia: DateTime, a: DateTime, b: DateTime): boolean {
  // Pela data, não pelo instante da meia-noite: em Havana a meia-noite acontece duas vezes no fim do horário de verão.
  if (b.minus({ milliseconds: 1 }).toISODate() !== dia.toISODate()) return false;
  const fimMinutos = b.toISODate() === dia.toISODate() ? minutoDoDia(b) : 24 * 60;
  return intervalo.start <= minutoDoDia(a) && fimMinutos <= intervalo.end;
}

/**
 * Instantes em que o relógio do fuso marca `minuto` no dia: um, nenhum (hora pulada no começo do horário de
 * verão) ou dois (hora repetida no fim). Procurar o segundo custa caro e só faz sentido no dia em que o fuso muda.
 */
function instantsAt(dia: DateTime, minuto: number, mudaFuso: boolean): DateTime[] {
  const [hour, minute] = [Math.floor(minuto / 60), minuto % 60];
  const instante = DateTime.fromObject({ year: dia.year, month: dia.month, day: dia.day, hour, minute }, { zone: dia.zone });
  if (!instante.isValid || instante.hour !== hour || instante.minute !== minute) return [];
  if (!mudaFuso) return [instante];
  return instante.getPossibleOffsets().sort((x, y) => +x - +y);
}

/**
 * Horários livres de `duration` minutos entre from e to. Os inícios seguem a grade do recurso
 * (múltiplos de slotMinutes desde a meia-noite local), cabem inteiros num intervalo do expediente
 * do dia (ou da exceção da data), fora de feriados, e com menos ocupações sobrepostas que a capacidade.
 * Todo horário devolvido passa pela mesma conta de expediente da reserva, inclusive nos dias de 23 e 25 horas.
 * Passar de `maxSlots` horários livres lança TooManySlotsError (a rota responde 422 window_too_large).
 */
export function availableSlots(agenda: Schedule, from: DateTime, to: DateTime, duration: number, maxSlots = MAX_SLOTS): Slot[] {
  const zona = agenda.timezone;
  const slots: Slot[] = [];
  let dia = from.setZone(zona).startOf('day');
  const ultimo = to.setZone(zona).toISODate()!;
  while (dia.toISODate()! <= ultimo) {
    // Com folga de 12 h para os dois lados: a consulta pode começar na segunda meia-noite de um dia repetido.
    const mudaFuso = dia.minus({ hours: 12 }).offset !== dia.plus({ hours: 36 }).offset;
    const doDia: Array<{ inicio: DateTime; fim: DateTime }> = [];
    for (const intervalo of intervalsOn(agenda, dia)) {
      const primeiro = Math.ceil(intervalo.start / agenda.slotMinutes) * agenda.slotMinutes;
      for (let minuto = primeiro; minuto < intervalo.end; minuto += agenda.slotMinutes) {
        for (const inicio of instantsAt(dia, minuto, mudaFuso)) {
          const fim = inicio.plus({ minutes: duration });
          if (inicio < from || fim > to || !fitsInterval(intervalo, dia, inicio, fim)) continue;
          if (maxConcurrent(agenda.busy, inicio, fim) >= agenda.capacity) continue;
          doDia.push({ inicio, fim });
        }
      }
    }
    if (slots.length + doDia.length > maxSlots) throw new TooManySlotsError();
    // Na hora repetida, a segunda passagem de 01:00 vem depois da primeira de 01:30.
    for (const { inicio, fim } of doDia.sort((x, y) => +x.inicio - +y.inicio)) {
      slots.push({ starts_at: inicio.toISO({ suppressMilliseconds: true })!, ends_at: fim.toISO({ suppressMilliseconds: true })! });
    }
    dia = dia.plus({ days: 1 }).startOf('day');
  }
  return slots;
}
