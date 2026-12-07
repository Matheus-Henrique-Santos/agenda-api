<?php

namespace AgendaApi\Laravel\Http\Middleware;

use Closure;
use AgendaApi\Laravel\InvalidWebhookSignature;
use AgendaApi\Laravel\WebhookSignature;
use Illuminate\Http\Request;
use Symfony\Component\HttpFoundation\Response;

/**
 * Recusa (401) entregas sem assinatura válida e deixa o evento conferido em
 * $request->attributes->get('agenda_event').
 *
 *     Route::post('/webhooks/agenda', AgendaWebhookController::class)->middleware('agenda.webhook');
 */
class VerifyAgendaSignature
{
    public function handle(Request $request, Closure $next): Response
    {
        try {
            $evento = WebhookSignature::verify(
                $request->getContent(),
                $request->header(WebhookSignature::HEADER),
                (string) config('agenda.webhook_secret'),
                (int) config('agenda.webhook_tolerance', 300),
            );
        } catch (InvalidWebhookSignature $e) {
            return response()->json(
                ['type' => 'about:blank', 'title' => 'Não autenticado', 'status' => 401, 'code' => 'invalid_signature', 'detail' => $e->getMessage()],
                401,
                ['Content-Type' => 'application/problem+json'],
            );
        }

        $request->attributes->set('agenda_event', $evento);

        return $next($request);
    }
}
