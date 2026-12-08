import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';

type Operacao = { responses: Record<string, { content?: Record<string, { schema: object }> }> };
type Spec = { paths: Record<string, Record<string, Operacao>> };

/**
 * Teste de contrato: confere toda resposta 2xx com corpo JSON que a suíte recebe contra o
 * schema documentado em /openapi.json para aquela rota e status. Assim a documentação não
 * consegue se afastar do que a API devolve sem quebrar o CI.
 */
export async function vigiarContrato(app: FastifyInstance) {
  const spec = app.swagger() as unknown as Spec;
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  const cache = new Map<string, ValidateFunction>();
  const rotas = Object.keys(spec.paths).map((caminho) => ({
    caminho,
    regex: new RegExp(`^${caminho.replace(/\{[^}]+\}/g, '[^/]+')}$`),
  }));
  const violacoes: string[] = [];
  const conferidas = new Set<string>();

  const conferir = (opcoes: InjectOptions, r: LightMyRequestResponse) => {
    if (r.statusCode < 200 || r.statusCode >= 300 || r.statusCode === 204) return;
    if (!String(r.headers['content-type'] ?? '').startsWith('application/json')) return;
    const metodo = String(opcoes.method ?? 'GET').toLowerCase();
    const caminho = String(opcoes.url ?? '').split('?')[0]!;
    if (!caminho.startsWith('/v1/')) return;
    const rota = rotas.find((x) => x.regex.test(caminho) && spec.paths[x.caminho]![metodo]);
    const chave = `${metodo.toUpperCase()} ${rota?.caminho ?? caminho} ${r.statusCode}`;
    const schema = rota && spec.paths[rota.caminho]![metodo]!.responses[String(r.statusCode)]?.content?.['application/json']?.schema;
    if (!schema) {
      violacoes.push(`${chave}: resposta sem schema na OpenAPI`);
      return;
    }
    let validar = cache.get(chave);
    if (!validar) cache.set(chave, (validar = ajv.compile(schema)));
    conferidas.add(chave);
    if (!validar(r.json())) violacoes.push(`${chave}: ${ajv.errorsText(validar.errors)} — corpo ${r.body.slice(0, 300)}`);
  };

  const original = app.inject.bind(app) as (o: InjectOptions) => Promise<LightMyRequestResponse>;
  (app as unknown as { inject: (o: InjectOptions) => Promise<LightMyRequestResponse> }).inject = async (opcoes) => {
    const r = await original(opcoes);
    conferir(opcoes, r);
    return r;
  };
  return { violacoes, conferidas };
}
