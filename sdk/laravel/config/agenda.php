<?php

return [
    // Endereço da agenda-api (no PC: ./dev.sh up sobe em http://localhost:8110).
    'url' => env('AGENDA_API_URL', 'http://localhost:8110'),

    // Chave ag_… do cliente (no ambiente local: ag_dev_matheus_123).
    'key' => env('AGENDA_API_KEY'),

    // Segredo whsec_… devolvido ao criar o webhook (só aparece uma vez).
    'webhook_secret' => env('AGENDA_API_WEBHOOK_SECRET'),

    // Janela aceita para o timestamp da assinatura, em segundos.
    'webhook_tolerance' => (int) env('AGENDA_API_WEBHOOK_TOLERANCE', 300),

    // Tempo máximo de cada requisição, em segundos.
    'timeout' => (int) env('AGENDA_API_TIMEOUT', 15),

    // Novas tentativas em 502/503/504 e em queda de conexão (POST só com Idempotency-Key).
    'retries' => (int) env('AGENDA_API_RETRIES', 2),
];
