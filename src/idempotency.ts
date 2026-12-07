import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { Db } from './db.js';
import { ProblemError } from './problem.js';

export interface Outcome<T> {
  status: number;
  body: T;
}

const CHAVE = /^[\x21-\x7E]{1,200}$/;

/** JSON com as chaves dos objetos em ordem: o mesmo pedido gera a mesma impressão digital. */
export function canonicalJson(valor: unknown): string {
  if (Array.isArray(valor)) return `[${valor.map(canonicalJson).join(',')}]`;
  if (valor && typeof valor === 'object') {
    const entradas = Object.entries(valor as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entradas.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(valor ?? null);
}

export function fingerprint(escopo: string, corpo: unknown): string {
  return createHash('sha256').update(`${escopo}\n${canonicalJson(corpo)}`, 'utf8').digest('hex');
}

export function readIdempotencyKey(valor: string | string[] | undefined): string | undefined {
  if (valor === undefined) return undefined;
  const chave = Array.isArray(valor) ? valor[0] : valor;
  if (chave === undefined || !CHAVE.test(chave)) {
    throw new ProblemError(400, 'invalid_idempotency_key', 'Idempotency-Key deve ter de 1 a 200 caracteres ASCII visíveis.');
  }
  return chave;
}

/**
 * Roda a operação numa transação. Com Idempotency-Key, a chave é reservada ANTES da operação (índice único):
 * um pedido repetido, mesmo simultâneo, espera o primeiro e recebe a mesma resposta (replayed = true);
 * a mesma chave com outro pedido → 422. Se a operação falhar, a chave volta junto com a transação.
 */
export async function runIdempotent<T>(
  db: Db,
  clientId: string,
  chave: string | undefined,
  escopo: string,
  corpo: unknown,
  operacao: (tx: pg.PoolClient) => Promise<Outcome<T>>,
): Promise<Outcome<T> & { replayed: boolean }> {
  const tx = await db.connect();
  try {
    await tx.query('BEGIN');
    if (chave !== undefined) {
      const digital = fingerprint(escopo, corpo);
      const reservada = await tx.query(
        `INSERT INTO idempotency_keys (client_id, key, fingerprint) VALUES ($1, $2, $3)
         ON CONFLICT (client_id, key) DO NOTHING RETURNING key`,
        [clientId, chave, digital],
      );
      if (reservada.rowCount === 0) {
        const { rows } = await tx.query<{ fingerprint: string; status_code: number | null; response: T }>(
          'SELECT fingerprint, status_code, response FROM idempotency_keys WHERE client_id = $1 AND key = $2',
          [clientId, chave],
        );
        await tx.query('COMMIT');
        const salvo = rows[0]!;
        if (salvo.fingerprint !== digital) {
          throw new ProblemError(422, 'idempotency_key_reused', 'Idempotency-Key já usada em outro pedido com dados diferentes.');
        }
        return { status: 200, body: salvo.response, replayed: true };
      }
      const resultado = await operacao(tx);
      await tx.query('UPDATE idempotency_keys SET status_code = $3, response = $4 WHERE client_id = $1 AND key = $2', [
        clientId,
        chave,
        resultado.status,
        JSON.stringify(resultado.body),
      ]);
      await tx.query('COMMIT');
      return { ...resultado, replayed: false };
    }
    const resultado = await operacao(tx);
    await tx.query('COMMIT');
    return { ...resultado, replayed: false };
  } catch (erro) {
    await tx.query('ROLLBACK').catch(() => undefined);
    throw erro;
  } finally {
    tx.release();
  }
}

/**
 * Apaga as Idempotency-Key com mais de `ttlHoras` (a garantia de repetição vale por esse tempo) em lotes
 * curtos, para não segurar a tabela, até não sobrar nenhuma vencida. Devolve quantas apagou.
 */
export async function sweepIdempotencyKeys(db: Db, ttlHoras = 24, lote = 1000): Promise<number> {
  let total = 0;
  for (;;) {
    const { rowCount } = await db.query(
      `DELETE FROM idempotency_keys
        WHERE ctid IN (SELECT ctid FROM idempotency_keys
                        WHERE created_at < now() - make_interval(hours => $1)
                        LIMIT $2)`,
      [ttlHoras, lote],
    );
    total += rowCount ?? 0;
    if ((rowCount ?? 0) < lote) return total;
  }
}
