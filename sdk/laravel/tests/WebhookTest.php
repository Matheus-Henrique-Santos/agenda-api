<?php

namespace AgendaApi\Laravel\Tests;

use AgendaApi\Laravel\InvalidWebhookSignature;
use AgendaApi\Laravel\WebhookSignature;
use Illuminate\Support\Facades\Route;

class WebhookTest extends TestCase
{
    private const CORPO = '{"id":"d1","type":"booking.created","created_at":"2026-12-07T12:00:00.000000Z","data":{"id":"b1","resource_id":"r1","external_ref":"os-1"}}';

    public function test_assinatura_igual_a_do_servidor(): void
    {
        // Mesmo algoritmo de sign() do servidor (src/webhooks.ts): HMAC-SHA256 de "t.corpo".
        $esperado = 't=1765000000,v1='.hash_hmac('sha256', '1765000000.'.self::CORPO, 'whsec_teste');
        $this->assertSame($esperado, WebhookSignature::sign('whsec_teste', self::CORPO, 1765000000));
    }

    public function test_verify_aceita_valida_e_recusa_alterada_antiga_e_malformada(): void
    {
        $agora = 1765000000;
        $cabecalho = WebhookSignature::sign('whsec_teste', self::CORPO, $agora);

        $this->assertSame('os-1', WebhookSignature::verify(self::CORPO, $cabecalho, 'whsec_teste', 300, $agora + 60)['data']['external_ref']);

        $casos = [
            'alterado' => [str_replace('os-1', 'os-2', self::CORPO), $cabecalho, 'whsec_teste', $agora, 'não confere'],
            'outro segredo' => [self::CORPO, $cabecalho, 'whsec_x', $agora, 'não confere'],
            'antiga' => [self::CORPO, $cabecalho, 'whsec_teste', $agora + 301, 'janela'],
            'ausente' => [self::CORPO, null, 'whsec_teste', $agora, 'ausente'],
            'malformada' => [self::CORPO, 'v1=abc', 'whsec_teste', $agora, 'malformado'],
            'sem segredo' => [self::CORPO, $cabecalho, '', $agora, 'AGENDA_API_WEBHOOK_SECRET'],
        ];
        foreach ($casos as $nome => [$corpo, $cab, $segredo, $momento, $mensagem]) {
            try {
                WebhookSignature::verify($corpo, $cab, $segredo, 300, $momento);
                $this->fail("$nome deveria ser recusado");
            } catch (InvalidWebhookSignature $e) {
                $this->assertStringContainsString($mensagem, $e->getMessage(), $nome);
            }
        }
    }

    public function test_middleware_libera_assinada_e_recusa_401_sem_assinatura(): void
    {
        Route::post('/webhooks/agenda', fn () => response()->json(['ref' => request()->attributes->get('agenda_event')['data']['external_ref']]))
            ->middleware('agenda.webhook');

        $cabecalho = WebhookSignature::sign('whsec_teste', self::CORPO, time());
        $this->call('POST', '/webhooks/agenda', [], [], [], ['HTTP_X_AGENDA_SIGNATURE' => $cabecalho, 'CONTENT_TYPE' => 'application/json'], self::CORPO)
            ->assertOk()
            ->assertJson(['ref' => 'os-1']);

        $this->call('POST', '/webhooks/agenda', [], [], [], ['CONTENT_TYPE' => 'application/json'], self::CORPO)
            ->assertStatus(401)
            ->assertJson(['code' => 'invalid_signature']);
    }
}
