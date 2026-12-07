<?php

namespace AgendaApi\Laravel\Tests;

use AgendaApi\Laravel\AgendaServiceProvider;
use Orchestra\Testbench\TestCase as Orchestra;

abstract class TestCase extends Orchestra
{
    protected function getPackageProviders($app): array
    {
        return [AgendaServiceProvider::class];
    }

    protected function defineEnvironment($app): void
    {
        $app['config']->set('agenda.url', 'http://agenda.test');
        $app['config']->set('agenda.key', 'ag_teste');
        $app['config']->set('agenda.webhook_secret', 'whsec_teste');
        $app['config']->set('agenda.retries', 1);
    }
}
