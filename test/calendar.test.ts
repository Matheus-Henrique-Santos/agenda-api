import { DateTime } from 'luxon';
import { describe, expect, it } from 'vitest';
import { availableSlots, fitsSchedule, maxConcurrent, type Schedule } from '../src/availability.js';
import { easterSunday, isUf, nationalHolidays, stateHolidays, UFS } from '../src/holidays.js';
import { parseClock, type Interval } from '../src/time.js';

const t = (a: string, b: string): Interval => ({ start: parseClock(a)!, end: parseClock(b)! });

describe('feriados', () => {
  it('Páscoa de 2024 a 2030 (Meeus)', () => {
    expect([2024, 2025, 2026, 2027, 2028, 2029, 2030].map(easterSunday)).toEqual([
      '2024-03-31', '2025-04-20', '2026-04-05', '2027-03-28', '2028-04-16', '2029-04-01', '2030-04-21',
    ]);
  });

  it('móveis de 2027: Carnaval 08 e 09/02 (facultativo), Sexta-feira Santa 26/03, Corpus Christi 27/05', () => {
    const ano = nationalHolidays(2027);
    const por = (nome: string) => ano.filter((h) => h.name.startsWith(nome)).map((h) => [h.date, h.type]);
    expect(por('Carnaval')).toEqual([['2027-02-08', 'optional'], ['2027-02-09', 'optional']]);
    expect(por('Sexta-feira Santa')).toEqual([['2027-03-26', 'national']]);
    expect(por('Corpus Christi')).toEqual([['2027-05-27', 'optional']]);
    expect(ano.map((h) => h.date)).toEqual([...ano.map((h) => h.date)].sort());
  });

  it('Consciência Negra é nacional só a partir de 2024', () => {
    expect(nationalHolidays(2023).some((h) => h.date === '2023-11-20')).toBe(false);
    expect(nationalHolidays(2026).find((h) => h.date === '2026-11-20')).toMatchObject({ type: 'national' });
    expect(nationalHolidays(2026).filter((h) => h.type === 'national')).toHaveLength(10);
  });

  it('estaduais por UF: as 27 existem; SP 09/07, RS 20/09, BA 02/07', () => {
    expect(UFS).toHaveLength(27);
    expect(isUf('SP')).toBe(true);
    expect(isUf('XX')).toBe(false);
    expect(stateHolidays(2026, 'SP')).toEqual([{ date: '2026-07-09', name: 'Revolução Constitucionalista', type: 'state', uf: 'SP' }]);
    expect(stateHolidays(2026, 'RS').map((h) => h.date)).toEqual(['2026-09-20']);
    expect(stateHolidays(2026, 'BA').map((h) => h.date)).toEqual(['2026-07-02']);
    expect(stateHolidays(2026, 'ES')).toEqual([]);
  });
});

function agenda(parcial: Partial<Schedule> = {}): Schedule {
  return {
    timezone: 'America/Sao_Paulo',
    slotMinutes: 15,
    capacity: 1,
    weekly: new Map([[1, [t('08:00', '12:00'), t('13:00', '18:00')]]]),
    exceptions: new Map(),
    closedDates: new Set(),
    busy: [],
    ...parcial,
  };
}

const sp = (iso: string) => DateTime.fromISO(iso, { zone: 'America/Sao_Paulo' });
const inicios = (slots: { starts_at: string }[]) => slots.map((s) => s.starts_at.slice(11, 16));

describe('disponibilidade', () => {
  // 07/12/2026 é segunda-feira.
  const dia = [sp('2026-12-07T00:00'), sp('2026-12-08T00:00')] as const;

  it('respeita os intervalos do expediente e a grade; duração que não cabe no fim fica de fora', () => {
    const slots = availableSlots(agenda(), ...dia, 60);
    expect(inicios(slots).slice(0, 2)).toEqual(['08:00', '08:15']);
    expect(inicios(slots)).toContain('11:00');
    expect(inicios(slots)).not.toContain('11:15');
    expect(inicios(slots)).toContain('13:00');
    expect(inicios(slots).at(-1)).toBe('17:00');
    expect(slots[0]).toEqual({ starts_at: '2026-12-07T08:00:00-03:00', ends_at: '2026-12-07T09:00:00-03:00' });
    expect(inicios(availableSlots(agenda(), ...dia, 300))).toEqual(["13:00"]);
    expect(availableSlots(agenda(), ...dia, 301)).toEqual([]);
  });

  it('feriado fecha o dia; exceção troca o horário só daquela data', () => {
    expect(availableSlots(agenda({ closedDates: new Set(['2026-12-07']) }), ...dia, 30)).toEqual([]);
    const especial = availableSlots(agenda({ exceptions: new Map([['2026-12-07', [t('09:00', '10:00')]]]) }), ...dia, 30);
    expect(inicios(especial)).toEqual(['09:00', '09:15', '09:30']);
    expect(availableSlots(agenda({ exceptions: new Map([['2026-12-07', []]]) }), ...dia, 30)).toEqual([]);
  });

  it('recurso em Manaus devolve horários com -04:00 e respeita o "from" no meio do dia', () => {
    const manaus = agenda({ timezone: 'America/Manaus' });
    const de = DateTime.fromISO('2026-12-07T15:30:00-03:00', { setZone: true }); // 14:30 em Manaus
    const slots = availableSlots(manaus, de, DateTime.fromISO('2026-12-07T23:00:00-03:00', { setZone: true }), 60);
    expect(slots[0]).toEqual({ starts_at: '2026-12-07T14:30:00-04:00', ends_at: '2026-12-07T15:30:00-04:00' });
    expect(slots.at(-1)!.starts_at).toBe('2026-12-07T17:00:00-04:00');
  });

  it('grade de 30 min e capacidade: ocupações sobrepostas consomem vagas', () => {
    const ocupado = { start: sp('2026-12-07T08:00'), end: sp('2026-12-07T09:00') };
    const um = availableSlots(agenda({ slotMinutes: 30, busy: [ocupado] }), ...dia, 30);
    expect(inicios(um).slice(0, 2)).toEqual(['09:00', '09:30']);
    const dois = availableSlots(agenda({ slotMinutes: 30, capacity: 2, busy: [ocupado] }), ...dia, 30);
    expect(inicios(dois)[0]).toBe('08:00');
    const cheio = availableSlots(agenda({ slotMinutes: 30, capacity: 2, busy: [ocupado, ocupado] }), ...dia, 30);
    expect(inicios(cheio)[0]).toBe('09:00');
  });

  // Viradas do horário de verão num domingo, com expediente de madrugada.
  const madrugada = (timezone: string) =>
    agenda({ timezone, slotMinutes: 30, weekly: new Map([[0, [t('00:00', '04:00')]]]) });
  const livresEm = (timezone: string, comeco: string, duracao: number) => {
    // Com deslocamento escrito: "00:00" sozinho é ambíguo onde a meia-noite se repete.
    const inicio = DateTime.fromISO(comeco, { zone: timezone });
    const plano = madrugada(timezone);
    const slots = availableSlots(plano, inicio, inicio.plus({ days: 1 }), duracao);
    for (const s of slots) {
      expect(fitsSchedule(plano, DateTime.fromISO(s.starts_at), DateTime.fromISO(s.ends_at)), `${s.starts_at} deveria ser reservável`).toBe(true);
    }
    return slots.map((s) => s.starts_at.slice(11, 16) + s.starts_at.slice(-6));
  };

  it('dia de 23 h: a hora pulada fica de fora e nenhum horário passa do fim do expediente', () => {
    expect(livresEm('America/New_York', '2027-03-14T00:00-05:00', 120)).toEqual(['00:00-05:00', '00:30-05:00', '01:00-05:00']);
  });

  it('dia de 25 h: a hora repetida aparece nas duas passagens, em ordem', () => {
    expect(livresEm('America/New_York', '2027-11-07T00:00-04:00', 60)).toEqual([
      '00:00-04:00', '00:30-04:00', '01:00-04:00', '01:30-04:00', '01:00-05:00', '01:30-05:00', '02:00-05:00', '02:30-05:00', '03:00-05:00',
    ]);
    expect(livresEm('Europe/Lisbon', '2027-10-31T00:00+01:00', 60)).toHaveLength(9);
  });

  it('meia-noite repetida (Havana) ou inexistente (Santiago): cada horário do dia é oferecido uma vez por passagem', () => {
    expect(livresEm('America/Havana', '2027-11-07T00:00-04:00', 60).slice(0, 4)).toEqual(['00:00-04:00', '00:30-04:00', '00:00-05:00', '00:30-05:00']);
    // A consulta que começa na segunda meia-noite ainda traz os horários dela.
    const segunda = DateTime.fromISO('2027-11-07T05:00:00Z', { zone: 'America/Havana' });
    const daSegunda = availableSlots(madrugada('America/Havana'), segunda, segunda.plus({ hours: 3 }), 30);
    expect(daSegunda.slice(0, 2).map((s) => s.starts_at.slice(11))).toEqual(['00:00:00-05:00', '00:30:00-05:00']);
    expect(livresEm('America/Santiago', '2027-09-05T01:00-03:00', 60)[0]).toBe('01:00-03:00');
  });

  it('expediente até 24:00 e intervalo que começa fora da grade', () => {
    const noite = agenda({ weekly: new Map([[1, [t('22:10', '24:00')]]]) });
    expect(inicios(availableSlots(noite, sp('2026-12-07T00:00'), sp('2026-12-09T00:00'), 60))).toEqual(['22:15', '22:30', '22:45', '23:00']);
  });
});

describe('reservas: capacidade e expediente', () => {
  const faixa = (a: string, b: string) => ({ start: sp(`2026-12-07T${a}`), end: sp(`2026-12-07T${b}`) });

  it('maxConcurrent conta ocupações simultâneas, não todas as que tocam o período', () => {
    const [inicio, fim] = [sp('2026-12-07T09:00'), sp('2026-12-07T11:00')];
    expect(maxConcurrent([], inicio, fim)).toBe(0);
    expect(maxConcurrent([faixa('09:00', '10:00'), faixa('10:00', '11:00')], inicio, fim)).toBe(1);
    expect(maxConcurrent([faixa('09:00', '10:30'), faixa('10:00', '11:00')], inicio, fim)).toBe(2);
    expect(maxConcurrent([faixa('08:00', '09:00'), faixa('11:00', '12:00')], inicio, fim)).toBe(0);
    expect(maxConcurrent([faixa('08:00', '12:00'), faixa('08:00', '12:00'), faixa('10:00', '10:15')], inicio, fim)).toBe(3);
  });

  it('fitsSchedule: cabe inteira num intervalo do dia; atravessar o almoço ou a meia-noite não', () => {
    const a = agenda();
    expect(fitsSchedule(a, sp('2026-12-07T08:00'), sp('2026-12-07T12:00'))).toBe(true);
    expect(fitsSchedule(a, sp('2026-12-07T11:30'), sp('2026-12-07T13:30'))).toBe(false);
    expect(fitsSchedule(a, sp('2026-12-07T07:45'), sp('2026-12-07T08:30'))).toBe(false);
    expect(fitsSchedule(a, sp('2026-12-08T09:00'), sp('2026-12-08T10:00'))).toBe(false); // terça sem expediente
    expect(fitsSchedule(agenda({ closedDates: new Set(['2026-12-07']) }), sp('2026-12-07T09:00'), sp('2026-12-07T10:00'))).toBe(false);
    const noite = agenda({ weekly: new Map([[1, [t('22:00', '24:00')]]]) });
    expect(fitsSchedule(noite, sp('2026-12-07T23:00'), sp('2026-12-08T00:00'))).toBe(true);
    expect(fitsSchedule(noite, sp('2026-12-07T23:00'), sp('2026-12-08T00:30'))).toBe(false);
    // Instante em outro fuso é convertido para o do recurso: 11:00 UTC = 08:00 em SP.
    expect(fitsSchedule(a, DateTime.fromISO('2026-12-07T11:00:00Z'), DateTime.fromISO('2026-12-07T12:00:00Z'))).toBe(true);
  });

  it('recurso sem expediente aceita qualquer horário (feriado não fecha); exceção na data ainda vale', () => {
    const livre = agenda({ weekly: new Map(), closedDates: new Set(['2026-12-07']) });
    expect(fitsSchedule(livre, sp('2026-12-07T03:00'), sp('2026-12-07T04:00'))).toBe(true);
    expect(fitsSchedule(livre, sp('2026-12-07T23:00'), sp('2026-12-08T01:00'))).toBe(true);
    expect(inicios(availableSlots(livre, sp('2026-12-07T00:00'), sp('2026-12-08T00:00'), 60)).slice(0, 2)).toEqual(['00:00', '00:15']);
    const comExcecao = agenda({ weekly: new Map(), exceptions: new Map([['2026-12-07', [t('09:00', '10:00')]]]) });
    expect(fitsSchedule(comExcecao, sp('2026-12-07T09:00'), sp('2026-12-07T10:00'))).toBe(true);
    expect(fitsSchedule(comExcecao, sp('2026-12-07T10:00'), sp('2026-12-07T11:00'))).toBe(false);
  });
});
