import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

export type Db = pg.Pool;

const pastaMigrations = fileURLToPath(new URL('../migrations/', import.meta.url));

/**
 * Pool com as quedas de conexão tratadas. Sem ouvinte de `error`, um reinício do PostgreSQL derrubava o
 * processo inteiro; com ele, a consulta em andamento falha, a conexão sai do pool e a próxima abre outra.
 * O ouvinte vai também em cada cliente: o do pool só cobre as conexões ociosas.
 */
export function createPool(
  url: string,
  aoPerder: (erro: Error) => void = (erro) => console.error(`conexão com o PostgreSQL perdida: ${erro.message}`),
): Db {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  pool.on('error', aoPerder);
  pool.on('connect', (cliente) => cliente.on('error', aoPerder));
  return pool;
}

/** Executa numa transação curta: COMMIT no fim, ROLLBACK se algo falhar. */
export async function inTransaction<T>(db: Db, operacao: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const tx = await db.connect();
  try {
    await tx.query('BEGIN');
    const resultado = await operacao(tx);
    await tx.query('COMMIT');
    return resultado;
  } catch (erro) {
    await tx.query('ROLLBACK').catch(() => undefined);
    throw erro;
  } finally {
    tx.release();
  }
}

/**
 * Trava a agenda do recurso até o fim da transação. Reservar, mover, trocar o expediente, criar exceção e
 * desativar passam por aqui, então quem bloqueia um dia já vê todas as reservas que entraram antes, e as que
 * chegam depois já respeitam o bloqueio. Pegue esta trava antes de qualquer trava de linha do recurso.
 */
export async function lockResource(tx: Pick<pg.PoolClient, 'query'>, resourceId: string): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('agenda:resource:' || $1, 0))", [resourceId]);
}

/**
 * Feriado do cliente × reservas em andamento. Cada reserva pega a trava compartilhada do cliente antes da do recurso;
 * criar feriado pega a exclusiva. Assim o feriado espera as reservas que já tinham lido os dias fechados, e as
 * seguintes já o enxergam, sem travar recurso por recurso.
 */
export async function lockHolidays(tx: Pick<pg.PoolClient, 'query'>, clientId: string, modo: 'ler' | 'mudar'): Promise<void> {
  const funcao = modo === 'ler' ? 'pg_advisory_xact_lock_shared' : 'pg_advisory_xact_lock';
  await tx.query(`SELECT ${funcao}(hashtextextended('agenda:holidays:' || $1, 0))`, [clientId]);
}

/** Aplica, em ordem e uma única vez, os arquivos migrations/NNN_*.sql. */
export interface MigrateOptions {
  /** Pasta das migrations (testes); padrão: migrations/ do pacote. */
  pasta?: string;
  /** Quantas vezes tentar uma migration que bate no lock_timeout (55P03) antes de desistir. Padrão 5. */
  tentativas?: number;
  /** Espera antes da 2ª tentativa; dobra a cada nova (500 ms, 1 s, 2 s, 4 s). */
  esperaMs?: number;
  /** Aviso a cada nova tentativa (o cli manda para o console). */
  aviso?: (msg: string) => void;
}

/** lock_not_available: a migration desistiu de esperar a trava (SET LOCAL lock_timeout) atrás de outra transação. */
const LOCK_NOT_AVAILABLE = '55P03';

/**
 * Aplica as migrations novas, uma por transação, sob uma trava consultiva (duas réplicas subindo juntas não
 * aplicam a mesma). Migration que bate no lock_timeout (uma transação longa segurando a tabela) é desfeita e
 * tentada de novo com espera crescente, em vez de derrubar o deploy na 1ª vez; qualquer outro erro falha na hora.
 */
export async function migrate(db: Db, opcoes: MigrateOptions = {}): Promise<string[]> {
  const { pasta = pastaMigrations, tentativas = 5, esperaMs = 500, aviso } = opcoes;
  const cliente = await db.connect();
  try {
    await cliente.query('SELECT pg_advisory_lock(728392)');
    await cliente.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const { rows } = await cliente.query<{ name: string }>('SELECT name FROM schema_migrations');
    const aplicadas = new Set(rows.map((r) => r.name));
    const arquivos = (await readdir(pasta)).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
    const novas: string[] = [];
    for (const arquivo of arquivos) {
      if (aplicadas.has(arquivo)) continue;
      const sql = await readFile(join(pasta, arquivo), 'utf8');
      for (let tentativa = 1; ; tentativa++) {
        await cliente.query('BEGIN');
        try {
          await cliente.query(sql);
          await cliente.query('INSERT INTO schema_migrations (name) VALUES ($1)', [arquivo]);
          await cliente.query('COMMIT');
          break;
        } catch (erro) {
          await cliente.query('ROLLBACK');
          const travada = (erro as { code?: string }).code === LOCK_NOT_AVAILABLE;
          if (!travada || tentativa >= tentativas) {
            const vezes = travada ? ` (${tentativa} tentativas esperando a trava)` : '';
            throw new Error(`migration ${arquivo} falhou${vezes}: ${(erro as Error).message}`, { cause: erro });
          }
          const espera = esperaMs * 2 ** (tentativa - 1);
          aviso?.(`migration ${arquivo}: tabela ocupada por outra transação (lock_timeout); nova tentativa em ${espera} ms (${tentativa + 1}/${tentativas})`);
          await new Promise((r) => setTimeout(r, espera));
        }
      }
      novas.push(arquivo);
    }
    return novas;
  } finally {
    await cliente.query('SELECT pg_advisory_unlock(728392)').catch(() => undefined);
    cliente.release();
  }
}

export async function ping(db: Db): Promise<boolean> {
  try {
    await db.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}
