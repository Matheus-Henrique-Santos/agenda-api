import { DateTime } from 'luxon';
import type { Interval } from './time.js';

export interface Schedule {
  timezone: string;
  slotMinutes: number;
  capacity: number;
  /** Expediente por dia da semana (0 = domingo … 6 = sábado). */
  weekly: Map<number, Interval[]>;
  /** Exceções por data local AAAA-MM-DD: [] = fechado; intervalos = horário especial do dia. */
  exceptions: Map<string, Interval[]>;
  /** Datas locais em que o recurso não abre (feriados que valem para ele). */
  closedDates: Set<string>;
  /** Ocupações confirmadas (cada uma consome 1 da capacidade enquanto se sobrepõe ao horário). */
  busy: Array<{ start: DateTime; end: DateTime }>;
}

export interface Slot {
  starts_at: string;
  ends_at: string;
}

/**
 * Horários livres de `duration` minutos entre from e to. Os inícios seguem a grade do recurso
 * (múltiplos de slotMinutes desde a meia-noite local), cabem inteiros num intervalo do expediente
 * do dia (ou da exceção da data), fora de feriados, e com menos ocupações sobrepostas que a capacidade.
 */
export function availableSlots(agenda: Schedule, from: DateTime, to: DateTime, duration: number): Slot[] {
  const zona = agenda.timezone;
  const slots: Slot[] = [];
  let dia = from.setZone(zona).startOf('day');
  const ultimo = to.setZone(zona).startOf('day');
  while (dia <= ultimo) {
    const data = dia.toISODate()!;
    const intervalos = agenda.closedDates.has(data) ? [] : (agenda.exceptions.get(data) ?? agenda.weekly.get(dia.weekday % 7) ?? []);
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
        const ocupados = agenda.busy.filter((b) => b.start < fim && b.end > inicio).length;
        if (ocupados >= agenda.capacity) continue;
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
