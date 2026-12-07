<?php

namespace AgendaApi\Laravel\Tests;

use AgendaApi\Laravel\AgendaClient;
use AgendaApi\Laravel\AgendaException;
use Illuminate\Http\Client\ConnectionException;
use Illuminate\Http\Client\Request;
use Illuminate\Support\Facades\Http;

class ClientTest extends TestCase
{
    private const RESERVA = [
        'id' => 'b1', 'resource_id' => 'r1', 'starts_at' => '2026-12-08T09:00:00-03:00', 'ends_at' => '2026-12-08T10:00:00-03:00',
        'status' => 'confirmed', 'external_ref' => 'os-1', 'metadata' => [],
    ];

    private function cliente(): AgendaClient
    {
        return $this->app->make(AgendaClient::class);
    }

    public function test_reserva_envia_bearer_idempotency_key_e_informa_replay(): void
    {
        Http::fake(['agenda.test/v1/bookings' => Http::sequence()
            ->push(self::RESERVA, 201, ['Idempotent-Replayed' => 'false'])
            ->push(self::RESERVA, 200, ['Idempotent-Replayed' => 'true'])]);

        $pedido = ['resource_id' => 'r1', 'starts_at' => '2026-12-08T09:00:00-03:00', 'ends_at' => '2026-12-08T10:00:00-03:00'];
        $this->assertFalse($this->cliente()->book($pedido, 'os-1-agendamento')['replayed']);
        $repetida = $this->cliente()->book($pedido, 'os-1-agendamento');

        $this->assertTrue($repetida['replayed']);
        $this->assertSame('b1', $repetida['booking']['id']);
        Http::assertSent(fn (Request $r) => $r->url() === 'http://agenda.test/v1/bookings'
            && $r->method() === 'POST'
            && $r->hasHeader('Authorization', 'Bearer ag_teste')
            && $r->hasHeader('Idempotency-Key', 'os-1-agendamento')
            && $r['resource_id'] === 'r1');
    }

    public function test_horario_ocupado_vira_excecao_com_codigo_sem_repetir(): void
    {
        Http::fake(['*' => Http::response(['status' => 409, 'code' => 'slot_unavailable', 'detail' => 'Horário ocupado.'], 409, ['Content-Type' => 'application/problem+json'])]);

        try {
            $this->cliente()->book(['resource_id' => 'r1', 'starts_at' => 'a', 'ends_at' => 'b'], 'chave-1');
            $this->fail('deveria lançar');
        } catch (AgendaException $e) {
            $this->assertSame(409, $e->status);
            $this->assertSame('slot_unavailable', $e->errorCode);
            $this->assertTrue($e->isSlotUnavailable());
            $this->assertFalse($e->isRetryable());
        }
        Http::assertSentCount(1);
    }

    public function test_queda_de_conexao_so_repete_get_ou_post_com_chave(): void
    {
        $chamadas = 0;
        Http::fake(function () use (&$chamadas) {
            $chamadas++;
            throw new ConnectionException('timeout');
        });

        $tentar = function (callable $f) {
            try {
                $f();
                $this->fail('deveria lançar');
            } catch (ConnectionException) {
            }
        };
        $pedido = ['resource_id' => 'r1', 'starts_at' => 'a', 'ends_at' => 'b'];

        $tentar(fn () => $this->cliente()->book($pedido));
        $this->assertSame(1, $chamadas, 'POST sem chave não pode ser reenviado (reservaria em dobro)');

        $chamadas = 0;
        $tentar(fn () => $this->cliente()->book($pedido, 'os-9-agendamento'));
        $this->assertSame(2, $chamadas, 'POST com Idempotency-Key é repetido (1 + retries)');

        $chamadas = 0;
        $tentar(fn () => $this->cliente()->getBooking('b1'));
        $this->assertSame(2, $chamadas, 'GET é repetido');
    }

    public function test_disponibilidade_e_busca_por_external_ref_montam_a_query(): void
    {
        Http::fake([
            'agenda.test/v1/availability*' => Http::response(['data' => [['starts_at' => 'x', 'ends_at' => 'y']]]),
            'agenda.test/v1/resources*' => Http::response(['data' => [], 'next_cursor' => null]),
        ]);

        $this->assertCount(1, $this->cliente()->availability('r1', '2026-12-08T00:00:00-03:00', '2026-12-09T00:00:00-03:00', 60));
        $this->assertNull($this->cliente()->findResourceByExternalRef('torque:bay:3'));

        Http::assertSent(fn (Request $r) => str_starts_with($r->url(), 'http://agenda.test/v1/availability?')
            && $r['resource'] === 'r1' && (int) $r['duration'] === 60 && $r['from'] === '2026-12-08T00:00:00-03:00');
        Http::assertSent(fn (Request $r) => str_starts_with($r->url(), 'http://agenda.test/v1/resources?')
            && $r['external_ref'] === 'torque:bay:3');
    }

    public function test_cancelar_sem_corpo_e_remover_webhook_204(): void
    {
        Http::fake([
            'agenda.test/v1/bookings/b1/cancel' => Http::response(['status' => 'cancelled'] + self::RESERVA),
            'agenda.test/v1/webhooks/w1' => Http::response(null, 204),
        ]);

        $this->assertSame('cancelled', $this->cliente()->cancelBooking('b1')['status']);
        $this->cliente()->deleteWebhook('w1');

        Http::assertSent(fn (Request $r) => $r->method() === 'POST' && $r->url() === 'http://agenda.test/v1/bookings/b1/cancel' && $r->body() === '');
        Http::assertSent(fn (Request $r) => $r->method() === 'DELETE' && $r->url() === 'http://agenda.test/v1/webhooks/w1');
    }

    public function test_sem_chave_configurada(): void
    {
        $this->expectException(AgendaException::class);
        (new AgendaClient('http://agenda.test', ''))->me();
    }
}
