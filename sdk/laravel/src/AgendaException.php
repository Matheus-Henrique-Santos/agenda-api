<?php

namespace AgendaApi\Laravel;

use RuntimeException;

/** Resposta de erro da agenda-api (application/problem+json) com o código estável da API. */
class AgendaException extends RuntimeException
{
    /** @param array<string, mixed> $body */
    public function __construct(
        public readonly int $status,
        public readonly string $errorCode,
        public readonly string $detail,
        public readonly array $body = [],
    ) {
        parent::__construct("agenda-api {$status} {$errorCode}: {$detail}", $status);
    }

    /** O horário foi ocupado por outra reserva (409 slot_unavailable): ofereça outro horário. */
    public function isSlotUnavailable(): bool
    {
        return $this->errorCode === 'slot_unavailable';
    }

    /** Vale tentar de novo mais tarde (serviço fora)? Repita com a MESMA Idempotency-Key. */
    public function isRetryable(): bool
    {
        return in_array($this->status, [429, 502, 503, 504], true);
    }
}
