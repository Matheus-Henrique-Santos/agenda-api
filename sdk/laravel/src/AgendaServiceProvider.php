<?php

namespace AgendaApi\Laravel;

use AgendaApi\Laravel\Http\Middleware\VerifyAgendaSignature;
use Illuminate\Routing\Router;
use Illuminate\Support\ServiceProvider;

class AgendaServiceProvider extends ServiceProvider
{
    public function register(): void
    {
        $this->mergeConfigFrom(__DIR__.'/../config/agenda.php', 'agenda');

        $this->app->singleton(AgendaClient::class, fn ($app) => new AgendaClient(
            (string) $app['config']->get('agenda.url'),
            (string) $app['config']->get('agenda.key'),
            (int) $app['config']->get('agenda.timeout', 15),
            (int) $app['config']->get('agenda.retries', 2),
        ));
    }

    public function boot(): void
    {
        $this->publishes([__DIR__.'/../config/agenda.php' => config_path('agenda.php')], 'agenda-config');

        $this->app->make(Router::class)->aliasMiddleware('agenda.webhook', VerifyAgendaSignature::class);
    }
}
