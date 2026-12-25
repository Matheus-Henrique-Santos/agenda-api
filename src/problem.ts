import type { FastifyReply } from 'fastify';

/** Erro de domínio que vira application/problem+json (RFC 9457). */
export class ProblemError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(detail);
  }
}

const TITULOS: Record<number, string> = {
  400: 'Requisição inválida',
  401: 'Não autenticado',
  403: 'Sem permissão',
  404: 'Não encontrado',
  409: 'Conflito',
  413: 'Conteúdo grande demais',
  415: 'Tipo de conteúdo não suportado',
  422: 'Não foi possível processar',
  500: 'Erro interno',
  503: 'Serviço indisponível',
};

/**
 * Corpo problem+json com o campo de compatibilidade `error: {code, message}`, que os adaptadores
 * já integrados (Torque em PHP, controlador_agendas em TypeScript) leem para registrar o motivo.
 */
export function problemBody(erro: ProblemError): Record<string, unknown> {
  return {
    type: 'about:blank',
    title: TITULOS[erro.status] ?? 'Erro',
    status: erro.status,
    code: erro.code,
    detail: erro.detail,
    ...erro.extra,
    error: { code: erro.code, message: erro.detail },
  };
}

const codigos = new WeakMap<FastifyReply, string>();

/** Resposta de sucesso que não mudou nada (ex.: cancelar o que já estava cancelado); a métrica conta à parte. */
export function markNoop(reply: FastifyReply, motivo: string): void {
  codigos.set(reply, motivo);
}

/** O `code` do problem+json que saiu nesta resposta, ou o motivo de markNoop (a métrica de reservas conta por ele). */
export function problemCodeOf(reply: FastifyReply): string | undefined {
  return codigos.get(reply);
}

export function sendProblem(reply: FastifyReply, erro: ProblemError): FastifyReply {
  codigos.set(reply, erro.code);
  return reply.code(erro.status).type('application/problem+json').send(problemBody(erro));
}
