import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, migrate, type Db } from '../src/db.js';

/**
 * Migration que bate no lock_timeout (outra transação segurando a tabela) tenta de novo com espera crescente;
 * qualquer outro erro falha na hora. Banco de verdade: a trava e o 55P03 são do PostgreSQL.
 */
let pg: StartedPostgreSqlContainer;

beforeAll(async () => {
  pg = await new PostgreSqlContainer('postgres:17-alpine').start();
});

afterAll(async () => {
  await pg?.stop();
});

/** Banco novo (schema próprio por teste) com uma pasta de migrations de mentira. */
async function cenario(migrations: Record<string, string>): Promise<{ db: Db; outra: Db; pasta: string; fim: () => Promise<void> }> {
  const schema = `m_${Math.random().toString(36).slice(2, 10)}`;
  const admin = createPool(pg.getConnectionUri());
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  const uri = `${pg.getConnectionUri()}?options=-c%20search_path%3D${schema}`;
  const db = createPool(uri);
  const outra = createPool(uri);
  const pasta = await mkdtemp(join(tmpdir(), 'agenda-migrations-'));
  for (const [nome, sql] of Object.entries(migrations)) await writeFile(join(pasta, nome), sql);
  return { db, outra, pasta, fim: async () => void (await Promise.all([db.end(), outra.end()])) };
}

const BASE = { '001_t.sql': 'CREATE TABLE t (id int);' };
const ALTERA = { '002_alter.sql': "SET LOCAL lock_timeout = '100ms';\nALTER TABLE t ADD COLUMN c int;" };

describe('migrate com a tabela ocupada', () => {
  it('espera a transação longa soltar a tabela e aplica, avisando cada nova tentativa', async () => {
    const c = await cenario(BASE);
    try {
      expect(await migrate(c.db, { pasta: c.pasta })).toEqual(['001_t.sql']);
      await writeFile(join(c.pasta, '002_alter.sql'), ALTERA['002_alter.sql']);

      const longa = await c.outra.connect();
      await longa.query('BEGIN');
      await longa.query('SELECT * FROM t'); // ACCESS SHARE até o COMMIT: o ALTER TABLE não consegue a trava
      const soltar = setTimeout(() => void longa.query('COMMIT').finally(() => longa.release()), 400);

      const avisos: string[] = [];
      const novas = await migrate(c.db, { pasta: c.pasta, esperaMs: 100, aviso: (m) => avisos.push(m) });
      clearTimeout(soltar);
      expect(novas).toEqual(['002_alter.sql']);
      expect(avisos.length).toBeGreaterThanOrEqual(1);
      expect(avisos[0]).toMatch(/002_alter\.sql.*lock_timeout.*nova tentativa em 100 ms \(2\/5\)/);
      const { rows } = await c.db.query("SELECT 1 FROM information_schema.columns WHERE table_name = 't' AND column_name = 'c'");
      expect(rows).toHaveLength(1);
    } finally {
      await c.fim();
    }
  });

  it('desiste depois das tentativas, sem marcar a migration como aplicada', async () => {
    const c = await cenario({ ...BASE });
    try {
      await migrate(c.db, { pasta: c.pasta });
      await writeFile(join(c.pasta, '002_alter.sql'), ALTERA['002_alter.sql']);
      const longa = await c.outra.connect();
      await longa.query('BEGIN');
      await longa.query('SELECT * FROM t');

      const avisos: string[] = [];
      await expect(migrate(c.db, { pasta: c.pasta, tentativas: 3, esperaMs: 10, aviso: (m) => avisos.push(m) })).rejects.toThrow(
        /migration 002_alter\.sql falhou \(3 tentativas esperando a trava\)/,
      );
      expect(avisos).toHaveLength(2);
      await longa.query('ROLLBACK');
      longa.release();
      const { rows } = await c.db.query("SELECT name FROM schema_migrations WHERE name = '002_alter.sql'");
      expect(rows).toHaveLength(0);
      // Tabela livre: a próxima subida aplica.
      expect(await migrate(c.db, { pasta: c.pasta })).toEqual(['002_alter.sql']);
    } finally {
      await c.fim();
    }
  });

  it('outro erro falha na 1ª vez, sem nova tentativa', async () => {
    const c = await cenario({ ...BASE, '002_ruim.sql': 'ALTER TABLE nao_existe ADD COLUMN c int;' });
    try {
      const avisos: string[] = [];
      await expect(migrate(c.db, { pasta: c.pasta, esperaMs: 10, aviso: (m) => avisos.push(m) })).rejects.toThrow(
        /^migration 002_ruim\.sql falhou: relation "nao_existe" does not exist/,
      );
      expect(avisos).toEqual([]);
      const { rows } = await c.db.query('SELECT name FROM schema_migrations ORDER BY name');
      expect(rows.map((r) => r.name)).toEqual(['001_t.sql']);
    } finally {
      await c.fim();
    }
  });
});
