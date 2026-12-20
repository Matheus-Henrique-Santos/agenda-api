import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { Deps } from '../app.js';
import { authenticate, requireScope } from '../auth.js';
import { inTransaction, lockHolidays } from '../db.js';
import type pg from 'pg';
import { isUf, nationalHolidays, stateHolidays, UFS, type Holiday, type Uf } from '../holidays.js';
import { ProblemError } from '../problem.js';
import { isCalendarDate } from '../time.js';

export interface ClientHoliday extends Holiday {
  id: string;
  recurring: boolean;
}

interface ClientHolidayRow {
  id: string;
  date: string;
  name: string;
  recurring: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Feriados do cliente no ano; os recorrentes são projetados (29/02 só em ano bissexto). */
export async function clientHolidays(db: Pick<pg.PoolClient, 'query'>, clientId: string, ano: number): Promise<ClientHoliday[]> {
  const { rows } = await db.query<ClientHolidayRow>(
    `SELECT id, to_char(date, 'YYYY-MM-DD') AS date, name, recurring FROM client_holidays
     WHERE client_id = $1 AND (extract(year FROM date) = $2 OR (recurring AND extract(year FROM date) <= $2))`,
    [clientId, ano],
  );
  const lista: ClientHoliday[] = [];
  for (const r of rows) {
    const data = r.recurring ? `${ano}${r.date.slice(4)}` : r.date;
    if (!isCalendarDate(data)) continue;
    lista.push({ id: r.id, date: data, name: r.name, type: 'client', recurring: r.recurring });
  }
  return lista;
}

/** Todos os feriados do ano para um cliente: nacionais, facultativos, estaduais (se houver UF) e os do cliente. */
export async function holidaysOf(db: Pick<pg.PoolClient, 'query'>, clientId: string, ano: number, uf: Uf | null): Promise<Holiday[]> {
  const lista: Holiday[] = [...nationalHolidays(ano), ...(uf ? stateHolidays(ano, uf) : []), ...(await clientHolidays(db, clientId, ano))];
  return lista.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

export function holidaysRoutes({ db }: Deps): FastifyPluginAsync {
  return async (instancia) => {
    const app = instancia.withTypeProvider<ZodTypeProvider>();
    app.addHook('onRequest', authenticate(db));

    app.get(
      '/v1/holidays',
      {
        preHandler: requireScope('resources:read'),
        schema: {
          querystring: z
            .object({
              year: z.coerce.number().int().min(1900).max(2200),
              uf: z.string().toUpperCase().refine(isUf, `UF inválida (use ${UFS.join(', ')})`).optional(),
            })
            .strict(),
        },
      },
      async (request) => ({ data: await holidaysOf(db, request.client.id, request.query.year, (request.query.uf as Uf | undefined) ?? null) }),
    );

    app.post(
      '/v1/holidays',
      {
        preHandler: requireScope('resources:write'),
        schema: {
          body: z
            .object({
              date: z.string().refine(isCalendarDate, 'use uma data válida AAAA-MM-DD'),
              name: z.string().trim().min(1).max(120),
              recurring: z.boolean().default(false),
            })
            .strict(),
        },
      },
      async (request, reply) => {
        const { date, name, recurring } = request.body;
        try {
          const { rows } = await inTransaction(db, async (tx) => {
            await lockHolidays(tx, request.client.id, 'mudar');
            return tx.query<ClientHolidayRow>(
              `INSERT INTO client_holidays (client_id, date, name, recurring) VALUES ($1, $2, $3, $4)
               RETURNING id, to_char(date, 'YYYY-MM-DD') AS date, name, recurring`,
              [request.client.id, date, name, recurring],
            );
          });
          const r = rows[0]!;
          return reply.code(201).send({ id: r.id, date: r.date, name: r.name, type: 'client', recurring: r.recurring });
        } catch (erro) {
          if ((erro as { code?: string }).code === '23505') {
            throw new ProblemError(409, 'holiday_exists', `Já existe um feriado seu em ${date}.`);
          }
          throw erro;
        }
      },
    );

    app.delete(
      '/v1/holidays/:id',
      { preHandler: requireScope('resources:write'), schema: { params: z.object({ id: z.string() }) } },
      async (request, reply) => {
        const { id } = request.params;
        const { rowCount } = UUID.test(id)
          ? await db.query('DELETE FROM client_holidays WHERE id = $1 AND client_id = $2', [id, request.client.id])
          : { rowCount: 0 };
        if (!rowCount) throw new ProblemError(404, 'holiday_not_found', 'Feriado não encontrado (os nacionais e estaduais não podem ser apagados).');
        return reply.code(204).send();
      },
    );
  };
}
