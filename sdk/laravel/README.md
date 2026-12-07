# agenda-api-laravel

Pacote Laravel 12/13 da [agenda-api](../../README.md): cliente HTTP (`AgendaClient`) e middleware `agenda.webhook` que confere o `X-Agenda-Signature`.

## Instalação

Ainda não está no Packagist: aponte o Composer para o diretório (ou para o repositório).

```json
"repositories": [{ "type": "path", "url": "../agenda-api/sdk/laravel" }]
```

```bash
composer require matheus-henrique-santos/agenda-api-laravel:@dev
php artisan vendor:publish --tag=agenda-config   # opcional
```

`.env`:

```dotenv
AGENDA_API_URL=http://localhost:8110
AGENDA_API_KEY=ag_dev_matheus_123
AGENDA_API_WEBHOOK_SECRET=whsec_...   # devolvido ao criar o webhook
```

## Uso

```php
use AgendaApi\Laravel\AgendaClient;
use AgendaApi\Laravel\AgendaException;

$agenda = app(AgendaClient::class);

$box = $agenda->findResourceByExternalRef('torque:bay:3')
    ?? $agenda->createResource(['name' => 'Box 3', 'external_ref' => 'torque:bay:3', 'uf' => 'SP'], 'torque-bay-3')['resource'];

$livres = $agenda->availability($box['id'], '2026-12-08T00:00:00-03:00', '2026-12-09T00:00:00-03:00', 60);

try {
    // Chave estável: o pedido pode ser repetido (inclusive após queda de conexão) sem reservar em dobro.
    $reserva = $agenda->book([
        'resource_id' => $box['id'],
        'starts_at' => $livres[0]['starts_at'],
        'ends_at' => $livres[0]['ends_at'],
        'external_ref' => "os-{$ordem->id}",
    ], "os-{$ordem->id}-agendamento")['booking'];
} catch (AgendaException $e) {
    if ($e->isSlotUnavailable()) { /* alguém reservou antes: ofereça outro horário */ }
    if ($e->errorCode === 'outside_hours') { /* fora do expediente ou feriado */ }
}
```

## Webhook

```php
// routes/api.php (rotas de API não passam pelo CSRF)
Route::post('/webhooks/agenda', AgendaWebhookController::class)->middleware('agenda.webhook');

// No controller: o evento já conferido
$evento = $request->attributes->get('agenda_event'); // ['id', 'type' => 'booking.moved', 'data' => [...]]
```

Se a rota ficar em `routes/web.php`, exclua-a do CSRF (`->withoutMiddleware(\Illuminate\Foundation\Http\Middleware\ValidateCsrfToken::class)`). As entregas podem repetir: deduplique pelo `id` do evento.
