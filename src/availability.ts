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
  if (+ultimoDia !== +dia) return false;
  const fimMinutos = b.toISODate() === dia.toISODate() ? minutoDoDia(b) : 24 * 60;
  const inicioMinutos = minutoDoDia(a);
  return intervalsOn(agenda, dia).some((i) => i.start <= inicioMinutos && fimMinutos <= i.end);
}

/**
 * Horários livres de `duration` minutos entre from e to. Os inícios seguem a grade do recurso
 * (múltiplos de slotMinutes desde a meia-noite local), cabem inteiros num intervalo do expediente
 * do dia (ou da exceção da data), fora de feriados, e com menos ocupações sobrepostas que a capacidade.
 * Passar de `maxSlots` horários livres lança TooManySlotsError (a rota responde 422 window_too_large).
 */
export function availableSlots(agenda: Schedule, from: DateTime, to: DateTime, duration: number, maxSlots = MAX_SLOTS): Slot[] {
  const zona = agenda.timezone;
  const slots: Slot[] = [];
  let dia = from.setZone(zona).startOf('day');
  const ultimo = to.setZone(zona).startOf('day');
  while (dia <= ultimo) {
    const intervalos = intervalsOn(agenda, dia);
    for (const intervalo of intervalos) {
      const primeiro = Math.ceil(intervalo.start / agenda.slotMinutes) * agenda.slotMinutes;
      for (let minuto = primeiro; minuto + duration <= intervalo.end; minuto += agenda.slotMinutes) {
        const inicio = DateTime.fromObject(
          { year: dia.year, month: dia.month, day: dia.day, hour: Math.floor(minuto / 60), minute: minuto % 60 },
          { zone: zona },
        );
        // Horário que não existe no fuso (início de horário de verão) fica de fora.
        if (!inicio.isValid || inicio.hour !== Math.floor(minuto / 60) || inicio.minute !== minuto % 60) continue;
        const fim = inicio.plus({ minutes: duration });
        if (inicio < from || fim > to) continue;
        if (maxConcurrent(agenda.busy, inicio, fim) >= agenda.capacity) continue;
        if (slots.length >= maxSlots) throw new TooManySlotsError();
        slots.push({
          starts_at: inicio.toISO({ suppressMilliseconds: true })!,
          ends_at: fim.toISO({ suppressMilliseconds: true })!,
        });
      }
    }
    dia = dia.plus({ days: 1 }).startOf('day');
  }
  return slots;
}
