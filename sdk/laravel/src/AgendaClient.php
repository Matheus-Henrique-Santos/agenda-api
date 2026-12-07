<?php

namespace AgendaApi\Laravel;

use Illuminate\Http\Client\ConnectionException;
use Illuminate\Http\Client\PendingRequest;
use Illuminate\Http\Client\RequestException;
use Illuminate\Http\Client\Response;
use Illuminate\Support\Facades\Http;

/**
 * Cliente fino da agenda-api. Devolve os arrays da API (snake_case, como no OpenAPI em /docs)
 * e transforma erros problem+json em AgendaException com o código estável (slot_unavailable, outside_hours…).
 */
class AgendaClient
{
    public function __construct(
        private readonly string $baseUrl,
        private readonly string $apiKey,
        private readonly int $timeout = 15,
        private readonly int $retries = 2,
    ) {
    }

    /** @return array{id: string, name: string, scopes: list<string>} */
    public function me(): array
    {
        return $this->json('get', '/v1/me');
    }

    /**
     * Cria o recurso (box, sala, profissional). Com $idempotencyKey, repetir devolve o mesmo recurso.
     *
     * @param  array{name: string, external_ref?: ?string, capacity?: int, timezone?: string, uf?: ?string, slot_minutes?: int, reminder_offsets?: list<int>}  $resource
     * @return array{resource: array<string, mixed>, replayed: bool}
     */
    public function createResource(array $resource, ?string $idempotencyKey = null): array
    {
        $resposta = $this->send('post', '/v1/resources', $resource, $idempotencyKey);

        return ['resource' => $resposta->json(), 'replayed' => $resposta->header('Idempotent-Replayed') === 'true'];
    }

    public function getResource(string $id): array
    {
        return $this->json('get', '/v1/resources/'.rawurlencode($id));
    }

    /** Acha o recurso pelo id do sistema de origem (ex.: "torque:bay:3"); null se não existe. */
    public function findResourceByExternalRef(string $externalRef): ?array
    {
        return $this->json('get', '/v1/resources', ['external_ref' => $externalRef, 'limit' => 1])['data'][0] ?? null;
    }

    /**
     * Substitui o expediente semanal: [['weekday' => 1, 'start' => '08:00', 'end' => '12:00'], …] (0 = domingo).
     *
     * @param  list<array{weekday: int, start: string, end: string}>  $hours
     */
    public function setHours(string $resourceId, array $hours): array
    {
        return $this->json('put', '/v1/resources/'.rawurlencode($resourceId).'/hours', ['hours' => $hours]);
    }

    /**
     * Horários livres (ISO-8601 com o deslocamento do fuso do recurso) para uma duração em minutos.
     *
     * @return list<array{starts_at: string, ends_at: string}>
     */
    public function availability(string $resourceId, string $from, string $to, int $durationMinutes): array
    {
        return $this->json('get', '/v1/availability', [
            'resource' => $resourceId, 'from' => $from, 'to' => $to, 'duration' => $durationMinutes,
        ])['data'];
    }

    /**
     * Reserva o horário. Use uma chave estável (ex.: "os-123-agendamento"): com ela o pedido pode ser
     * repetido com segurança, inclusive depois de queda de conexão. Horário ocupado → AgendaException
     * com isSlotUnavailable(); fora do expediente ou feriado → 422 outside_hours.
     *
     * @param  array{resource_id: string, starts_at: string, ends_at: string, external_ref?: ?string, metadata?: ?array<string, mixed>}  $booking
     * @return array{booking: array<string, mixed>, replayed: bool}
     */
    public function book(array $booking, ?string $idempotencyKey = null): array
    {
        $resposta = $this->send('post', '/v1/bookings', $booking, $idempotencyKey);

        return ['booking' => $resposta->json(), 'replayed' => $resposta->header('Idempotent-Replayed') === 'true'];
    }

    public function getBooking(string $id): array
    {
        return $this->json('get', '/v1/bookings/'.rawurlencode($id));
    }

    /**
     * @param  array{resource?: string, from?: string, to?: string, external_ref?: string, status?: string, limit?: int, cursor?: string}  $query
     * @return array{data: list<array<string, mixed>>, next_cursor: ?string}
     */
    public function listBookings(array $query = []): array
    {
        return $this->json('get', '/v1/bookings', array_filter($query, fn ($v) => $v !== null && $v !== ''));
    }

    /** Move a reserva (mesmas regras de capacidade e expediente; pode trocar de recurso). */
    public function moveBooking(string $id, array $changes): array
    {
        return $this->json('patch', '/v1/bookings/'.rawurlencode($id), $changes);
    }

    /** Cancela (idempotente: cancelar de novo devolve a reserva já cancelada). */
    public function cancelBooking(string $id): array
    {
        return $this->json('post', '/v1/bookings/'.rawurlencode($id).'/cancel');
    }

    /** O segredo (whsec_…) só vem nesta resposta: guarde-o em AGENDA_API_WEBHOOK_SECRET. */
    public function createWebhook(string $url, ?array $events = null): array
    {
        return $this->json('post', '/v1/webhooks', array_filter(['url' => $url, 'events' => $events], fn ($v) => $v !== null));
    }

    public function listWebhooks(): array
    {
        return $this->json('get', '/v1/webhooks')['data'];
    }

    public function deleteWebhook(string $id): void
    {
        $this->json('delete', '/v1/webhooks/'.rawurlencode($id));
    }

    public function listDeliveries(string $webhookId): array
    {
        return $this->json('get', '/v1/webhooks/'.rawurlencode($webhookId).'/deliveries')['data'];
    }

    /**
     * Novas tentativas em queda de conexão e 502/503/504, só quando o pedido é seguro de repetir:
     * leitura (GET) ou escrita com Idempotency-Key (o servidor devolve o mesmo resultado em vez de
     * reservar de novo).
     */
    private function http(bool $repeatOnConnectionError): PendingRequest
    {
        if ($this->apiKey === '') {
            throw new AgendaException(0, 'missing_api_key', 'Configure AGENDA_API_KEY.');
        }

        return Http::baseUrl(rtrim($this->baseUrl, '/'))
            ->withToken($this->apiKey)
            ->acceptJson()
            ->timeout($this->timeout)
            ->retry(
                $this->retries + 1,
                fn (int $tentativa) => 200 * $tentativa,
                fn ($e) => $repeatOnConnectionError && ($e instanceof ConnectionException
                    || ($e instanceof RequestException && in_array($e->response->status(), [502, 503, 504], true))),
                throw: false,
            );
    }

    private function json(string $method, string $path, array $body = []): array
    {
        return $this->send($method, $path, $body)->json() ?? [];
    }

    private function send(string $method, string $path, array $body = [], ?string $idempotencyKey = null): Response
    {
        $seguro = $method === 'get' || $idempotencyKey !== null;
        $pendente = $this->http($seguro);
        if ($idempotencyKey !== null) {
            $pendente = $pendente->withHeaders(['Idempotency-Key' => $idempotencyKey]);
        }
        $resposta = match ($method) {
            'get' => $pendente->get($path, $body),
            'delete' => $pendente->delete($path),
            default => $body === [] ? $pendente->send(strtoupper($method), $path) : $pendente->asJson()->{$method}($path, $body),
        };
        if ($resposta->failed()) {
            $problema = $resposta->json();
            $problema = is_array($problema) ? $problema : [];

            throw new AgendaException(
                $resposta->status(),
                is_string($problema['code'] ?? null) ? $problema['code'] : 'http_error',
                is_string($problema['detail'] ?? null) ? $problema['detail'] : mb_substr($resposta->body(), 0, 300),
                $problema,
            );
        }

        return $resposta;
    }
}
