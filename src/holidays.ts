/**
 * Feriados brasileiros calculados (sem tabela por ano): fixos nacionais, móveis a partir da Páscoa
 * e datas fixas estaduais. Feriados municipais e fechamentos próprios entram como feriados do cliente.
 */

export type HolidayType = 'national' | 'optional' | 'state' | 'client';

export interface Holiday {
  date: string;
  name: string;
  type: HolidayType;
  uf?: string;
}

export const UFS = [
  'AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA',
  'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO',
] as const;
export type Uf = (typeof UFS)[number];

/**
 * Datas fixas estaduais mais comuns (lei estadual). Estados sem data fixa própria ficam vazios;
 * o que faltar (inclusive feriados municipais) o cliente cadastra em POST /v1/holidays.
 */
const ESTADUAIS: Record<Uf, Array<[mesDia: string, nome: string]>> = {
  AC: [['01-23', 'Dia do Evangélico'], ['06-15', 'Aniversário do Acre'], ['08-06', 'Início da Revolução Acreana'], ['09-05', 'Dia da Amazônia'], ['11-17', 'Tratado de Petrópolis']],
  AL: [['06-24', 'São João'], ['06-29', 'São Pedro'], ['09-16', 'Emancipação Política de Alagoas']],
  AP: [['03-19', 'Dia de São José'], ['09-13', 'Criação do Território Federal do Amapá']],
  AM: [['09-05', 'Elevação do Amazonas à categoria de província']],
  BA: [['07-02', 'Independência da Bahia']],
  CE: [['03-19', 'Dia de São José'], ['03-25', 'Data Magna do Ceará']],
  DF: [['11-30', 'Dia do Evangélico']],
  ES: [],
  GO: [],
  MA: [['07-28', 'Adesão do Maranhão à Independência']],
  MT: [],
  MS: [['10-11', 'Criação do Estado de Mato Grosso do Sul']],
  MG: [],
  PA: [['08-15', 'Adesão do Pará à Independência']],
  PB: [['08-05', 'Fundação do Estado da Paraíba']],
  PR: [['12-19', 'Emancipação Política do Paraná']],
  PE: [['03-06', 'Data Magna de Pernambuco']],
  PI: [['03-13', 'Dia da Batalha do Jenipapo'], ['10-19', 'Dia do Piauí']],
  RJ: [['04-23', 'Dia de São Jorge']],
  RN: [['10-03', 'Mártires de Cunhaú e Uruaçu']],
  RS: [['09-20', 'Revolução Farroupilha']],
  RO: [['01-04', 'Criação do Estado de Rondônia'], ['06-18', 'Dia do Evangélico']],
  RR: [['10-05', 'Criação do Estado de Roraima']],
  SC: [],
  SP: [['07-09', 'Revolução Constitucionalista']],
  SE: [['07-08', 'Emancipação Política de Sergipe']],
  TO: [['03-18', 'Autonomia do Tocantins'], ['09-08', 'Nossa Senhora da Natividade'], ['10-05', 'Criação do Estado do Tocantins']],
};

const FIXOS: Array<[mesDia: string, nome: string, desde?: number]> = [
  ['01-01', 'Confraternização Universal'],
  ['04-21', 'Tiradentes'],
  ['05-01', 'Dia do Trabalho'],
  ['09-07', 'Independência do Brasil'],
  ['10-12', 'Nossa Senhora Aparecida'],
  ['11-02', 'Finados'],
  ['11-15', 'Proclamação da República'],
  // Lei 14.759/2023: feriado nacional a partir de 2024.
  ['11-20', 'Dia Nacional de Zumbi e da Consciência Negra', 2024],
  ['12-25', 'Natal'],
];

const pad = (n: number) => String(n).padStart(2, '0');

function isoDate(ano: number, mes: number, dia: number): string {
  return `${ano}-${pad(mes)}-${pad(dia)}`;
}

/** Domingo de Páscoa (algoritmo de Meeus/Jones/Butcher, calendário gregoriano). */
export function easterSunday(ano: number): string {
  const a = ano % 19;
  const b = Math.floor(ano / 100);
  const c = ano % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mes = Math.floor((h + l - 7 * m + 114) / 31);
  const dia = ((h + l - 7 * m + 114) % 31) + 1;
  return isoDate(ano, mes, dia);
}

function plusDays(data: string, dias: number): string {
  const [ano, mes, dia] = data.split('-').map(Number) as [number, number, number];
  const d = new Date(Date.UTC(ano, mes - 1, dia + dias));
  return isoDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

const porData = (a: Holiday, b: Holiday) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0);

/** Nacionais (fixos + Sexta-feira Santa) e pontos facultativos nacionais (Carnaval e Corpus Christi). */
export function nationalHolidays(ano: number): Holiday[] {
  const pascoa = easterSunday(ano);
  const lista: Holiday[] = FIXOS.filter(([, , desde]) => desde === undefined || ano >= desde).map(([md, name]) => ({
    date: `${ano}-${md}`,
    name,
    type: 'national',
  }));
  lista.push(
    { date: plusDays(pascoa, -48), name: 'Carnaval (segunda-feira)', type: 'optional' },
    { date: plusDays(pascoa, -47), name: 'Carnaval (terça-feira)', type: 'optional' },
    { date: plusDays(pascoa, -2), name: 'Sexta-feira Santa', type: 'national' },
    { date: plusDays(pascoa, 60), name: 'Corpus Christi', type: 'optional' },
  );
  return lista.sort(porData);
}

export function stateHolidays(ano: number, uf: Uf): Holiday[] {
  return ESTADUAIS[uf].map(([md, name]) => ({ date: `${ano}-${md}`, name, type: 'state' as const, uf })).sort(porData);
}

export function isUf(valor: string): valor is Uf {
  return (UFS as readonly string[]).includes(valor);
}
