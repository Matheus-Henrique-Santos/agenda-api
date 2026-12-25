# agenda-api

[![CI](https://github.com/Matheus-Henrique-Santos/agenda-api/actions/workflows/ci.yml/badge.svg)](https://github.com/Matheus-Henrique-Santos/agenda-api/actions/workflows/ci.yml)

API de agenda plugável: **recursos** (profissional, box de oficina, sala), **expediente semanal**, **exceções por data**, feriados brasileiros, disponibilidade e reservas sem sobreposição. Feita para vários sistemas usarem a mesma agenda — hoje o Torque (oficina, Laravel) e o controlador_agendas (clínica, NestJS) já têm adaptador para ela.

**Decisões em 5 linhas**

1. Node 24 + TypeScript + Fastify 5 + zod 4; PostgreSQL 17 é a fonte da verdade (concorrência resolvida no banco, sem Redis).
2. Multi-cliente por chave de API `ag_…` (só o SHA-256 fica no banco), com escopos; recurso de outro cliente responde **404**.
3. `Idempotency-Key` nos POST que criam o que não pode duplicar — `POST /v1/resources` e `POST /v1/bookings`: a chave é reservada no banco antes da operação, então repetir (mesmo ao mesmo tempo) devolve o mesmo resultado. Nas demais rotas o cabeçalho é ignorado (cancelar já é idempotente; antes de repetir `POST /v1/webhooks` após timeout, confira `GET /v1/webhooks`).
4. Erros em `application/problem+json` com `code` estável **e** `error: {code, message}` (contrato que os adaptadores já leem).
5. Horários guardados em minutos no fuso IANA de cada recurso; intervalos sobrepostos são recusados com 422.

## Rodar localmente

Pré-requisito: Docker Desktop (Windows/macOS, backend WSL2 no Windows) ou Docker Engine (Linux/WSL).

**Windows (PowerShell):**

```powershell
git clone https://github.com/Matheus-Henrique-Santos/agenda-api.git
cd agenda-api
powershell -ExecutionPolicy Bypass -File .\dev.ps1            # sobe
powershell -ExecutionPolicy Bypass -File .\dev.ps1 -Acao Status
powershell -ExecutionPolicy Bypass -File .\dev.ps1 -Acao Reset -Sim   # apaga o banco local e sobe de novo
```

**WSL / Linux:**

```bash
git clone https://github.com/Matheus-Henrique-Santos/agenda-api.git ~/agenda-api
cd ~/agenda-api
./dev.sh            # sobe   (também: down, reset, logs, status, validate)
```

O script confere o Docker e a porta, cria o `.env`, sobe API + PostgreSQL, aplica as migrations e espera o healthcheck. Ao final:

- API: `http://localhost:8110` (só em 127.0.0.1; o PostgreSQL não é publicado)
- Chave dev: **`ag_dev_matheus_123`** — cliente "Matheus" com todos os escopos, criada só com `DEV_SEED=true` e recusada com `APP_ENV=production`.

No PowerShell use `curl.exe` (o `curl` de lá é apelido do `Invoke-WebRequest`) ou `Invoke-RestMethod`:

```powershell
$H = @{ Authorization = 'Bearer ag_dev_matheus_123'; 'Idempotency-Key' = 'box-1' }
$box = Invoke-RestMethod http://localhost:8110/v1/resources -Method Post -Headers $H -ContentType 'application/json' `
  -Body '{"name":"Box 1","external_ref":"torque:workshop:1:bay:1"}'
Invoke-RestMethod "http://localhost:8110/v1/resources/$($box.id)/hours" -Method Put -Headers @{ Authorization = 'Bearer ag_dev_matheus_123' } `
  -ContentType 'application/json' -Body '{"hours":[{"weekday":1,"start":"08:00","end":"12:00"},{"weekday":1,"start":"13:00","end":"18:00"}]}'
```

```bash
H='Authorization: Bearer ag_dev_matheus_123'
BOX=$(curl -s localhost:8110/v1/resources -H "$H" -H 'Idempotency-Key: box-1' -H 'content-type: application/json' \
  -d '{"name":"Box 1","external_ref":"torque:workshop:1:bay:1"}' | jq -r .id)
curl -s -X PUT localhost:8110/v1/resources/$BOX/hours -H "$H" -H 'content-type: application/json' \
  -d '{"hours":[{"weekday":1,"start":"08:00","end":"12:00"},{"weekday":1,"start":"13:00","end":"18:00"}]}'
curl -s "localhost:8110/v1/availability?resource=$BOX&duration=60&from=2027-05-24T00:00:00-03:00&to=2027-05-29T00:00:00-03:00" -H "$H"
curl -s localhost:8110/v1/bookings -H "$H" -H 'Idempotency-Key: os-42' -H 'content-type: application/json' \
  -d "{\"resource_id\":\"$BOX\",\"starts_at\":\"2027-05-24T09:00:00-03:00\",\"ends_at\":\"2027-05-24T10:00:00-03:00\",\"external_ref\":\"os-42\"}"
```

Chave para outro sistema (mostrada uma única vez):

```bash
docker compose exec api node dist/cli.js create-client --name Torque --scopes resources:read,resources:write,bookings:read,bookings:write
```

### Validar no seu PC

Um comando sobe a stack (se ainda não estiver no ar) e percorre a API como um cliente faria: cadastra um recurso com expediente, consulta feriados e horários livres, reserva, tenta o horário ocupado (recusado), remarca, cancela e cadastra um webhook. Usa um recurso novo a cada execução e o desativa no fim.

```bash
./dev.sh validate          # WSL / Linux
```

```powershell
powershell -ExecutionPolicy Bypass -File .\dev.ps1 Validate         # Windows (PowerShell 5.1 ou 7)
```

Precisa do **Node.js 20+** (Windows: `winget install OpenJS.NodeJS.LTS`; WSL: `nvm install --lts`), sem instalar pacote nenhum. Cada fluxo sai com ✓ ou ✗ e o motivo, e no fim vem o resumo:

```text
Validação: 9/9 fluxos ok
Relatório: validacao/2026-12-17_2105/relatorio.md
```

A pasta `validacao/<data>/` (fora do Git) guarda `relatorio.md`, `resultado.json` e `feriados-2027-sp.json`. O código de saída é diferente de 0 se algum fluxo falhar. O CI roda os dois scripts a cada mudança.

## API (v1)

Documentação interativa: **http://localhost:8110/docs** (Swagger UI) e o contrato em `GET /openapi.json` (OpenAPI 3.1 gerado dos mesmos schemas zod que validam as requisições — não tem como a documentação divergir da validação).

Autenticação: `Authorization: Bearer ag_…`. JSON em snake_case. Escopos: `resources:read`, `resources:write`, `bookings:read`, `bookings:write`, `webhooks:manage`, `admin` (vale todos).

| Método | Rota | O que faz |
|---|---|---|
| `GET` | `/health` | Saúde (PostgreSQL), sem chave |
| `GET` | `/v1/me` | Cliente da chave e escopos |
| `POST` | `/v1/resources` | Cria recurso `{name, external_ref?, capacity?=1, timezone?=America/Sao_Paulo, uf?, slot_minutes?=15, closed_on_optional_holidays?=false, holiday_calendar?=null, reminder_offsets?=[1440]}` → **201** `{id, …}` |
| `GET` | `/v1/resources` | Lista paginada (`?external_ref=`, `?active=`, `?limit=1..100`, `?cursor=`) → `{data, next_cursor}` |
| `GET` / `PATCH` | `/v1/resources/{id}` | Lê / altera só os campos enviados |
| `DELETE` | `/v1/resources/{id}` | Desativa (não apaga) → 204 |
| `GET` / `PUT` | `/v1/resources/{id}/hours` | Expediente semanal; `PUT` substitui tudo: `{hours: [{weekday 0–6 (0 = domingo), start "HH:MM", end "HH:MM"}]}` |
| `GET` | `/v1/resources/{id}/exceptions` | Exceções por data (`?from=AAAA-MM-DD&to=…`) |
| `POST` | `/v1/resources/{id}/exceptions` | `{date, closed: true}` (dia fechado) **ou** `{date, intervals: [{start, end}]}` (horário especial), `reason?` → 201. Horário especial em feriado não abre o dia: a resposta traz `warning` |
| `DELETE` | `/v1/resources/{id}/exceptions/{exceptionId}` | Remove a exceção → 204 |
| `GET` | `/v1/holidays?year=2027&uf=SP` | Feriados do ano: `{data: [{date, name, type: national\|optional\|state\|client}]}` |
| `POST` / `DELETE` | `/v1/holidays`, `/v1/holidays/{id}` | Feriados do cliente (municipais, recesso): `{date, name, recurring?}` — `recurring` repete todo ano |
| `GET` | `/v1/availability?resource&from&to&duration` | Horários livres: `{data: [{starts_at, ends_at}]}` (ISO-8601 com o deslocamento do fuso do recurso) |
| `POST` | `/v1/bookings` | Reserva `{resource_id, starts_at, ends_at, external_ref?, metadata?}` → **201** `{id, status: confirmed, …}` \| 409 \| 422 |
| `GET` | `/v1/bookings` | Lista (`?resource=`, `?from=&to=` sobrepostas ao período, `?external_ref=`, `?status=confirmed\|cancelled`, `?limit=`, `?cursor=`) → `{data, next_cursor}` |
| `GET` / `PATCH` | `/v1/bookings/{id}` | Lê / move (`resource_id`, `starts_at`, `ends_at`, mesmas regras de uma reserva nova) ou altera `external_ref`/`metadata` |
| `POST` | `/v1/bookings/{id}/cancel` | Cancela (sem corpo); cancelar de novo devolve **200** com a mesma reserva |
| `POST` | `/v1/webhooks` | `{url, events?}` (padrão: todos) → **201** com `secret` (`whsec_…`, mostrado só aqui) |
| `GET` / `DELETE` | `/v1/webhooks`, `/v1/webhooks/{id}` | Lista (sem o segredo) / desativa → 204 |
| `GET` | `/v1/webhooks/{id}/deliveries` | Últimas 50 entregas: `status` (`pending`/`delivered`/`failed`), `attempts`, `last_status`, `last_error`, `next_attempt_at` |

### Feriados e disponibilidade

- **Nacionais** (fixos + Sexta-feira Santa) fecham todos os recursos; Dia da Consciência Negra (20/11) é nacional desde 2024.
- **Pontos facultativos** (Carnaval segunda e terça, Corpus Christi) só fecham o recurso com `closed_on_optional_holidays: true`.
- **Estaduais**: datas fixas da UF do recurso (`uf`). Os móveis vêm da Páscoa (algoritmo de Meeus), sem tabela por ano.
- **Do cliente**: valem para todos os recursos dele (feriado municipal, recesso).
- **Calendário do calendario-api** (serviço de feriados e dias úteis; opcional, por recurso): com `HOLIDAY_DRIVER=calendario-api`, o recurso pode ter `holiday_calendar`:
  - `national` — feriados por lei, com estaduais da `uf` do recurso (inclui móveis estaduais como a terça de Carnaval do RJ);
  - `banking` — calendário ANBIMA/B3: Carnaval (segunda e terça) e Corpus Christi **fecham** (para caixa, tesouraria, atendimento bancário);
  - `ca:<id>` — calendário próprio criado no calendario-api (feriado municipal, recesso da empresa, "abre no Carnaval"); precisa existir lá (senão **422** `holiday_calendar_not_found`).

  Com calendário, os nacionais/estaduais embutidos dão lugar aos do serviço; os feriados do cliente daqui continuam valendo e `closed_on_optional_holidays` continua fechando os pontos facultativos. `null` (padrão) = comportamento de sempre. Sem o driver, `holiday_calendar` é recusado (**422** `holiday_driver_disabled`).
  As respostas do serviço ficam em cache por `CALENDARIO_API_CACHE_SECONDS` (padrão 300) e depois são revalidadas com `If-None-Match` (ETag). **Se o calendario-api cair** (timeout `CALENDARIO_API_TIMEOUT_MS`, padrão 2000), a agenda segue com o último calendário lido; sem nenhum (ou com o cache em 0), com os feriados embutidos e um aviso no log (*fail-open*: melhor abrir num feriado bancário do que parar as reservas). Depois de 15 s tenta de novo. Vale só para recursos **com expediente**: sem expediente, feriado não fecha (ver Reservas).

  ```bash
  # .env da agenda (no compose, o calendario-api do ./dev.sh dele fica em host.docker.internal:8150)
  HOLIDAY_DRIVER=calendario-api
  CALENDARIO_API_URL=http://host.docker.internal:8150
  CALENDARIO_API_KEY=ca_dev_matheus_123
  ```
- `availability`: `from` e `to` são instantes ISO-8601 com fuso (ex.: `2027-05-24T00:00:00-03:00`), no máximo 62 dias (contados no fuso do recurso); `duration` em minutos (5–1440). Os inícios seguem a grade do recurso (`slot_minutes`, contada da meia-noite local), cabem inteiros num intervalo do expediente do dia (ou da exceção da data) e respeitam a capacidade. Horário que já começou não aparece, mesmo com `from` no passado: dá para pedir "hoje desde 00:00". Em fusos com horário de verão, a hora pulada não é oferecida e a repetida aparece duas vezes, cada uma com o seu deslocamento.

### Reservas

- A reserva ocupa `[starts_at, ends_at)`: terminar às 10:00 e outra começar às 10:00 não é conflito. Duração máxima de 24 horas; instantes ISO-8601 com fuso, devolvidos no fuso do recurso.
- **Capacidade**: o recurso aceita até `capacity` reservas **simultâneas** (com `capacity: 1`, nenhuma sobreposição). Cada reserva/movimento trava a agenda do recurso no PostgreSQL (`pg_advisory_xact_lock`) antes de contar as ocupações (e a busca no calendario-api acontece antes da trava), então 20 pedidos no mesmo horário dão exatamente `capacity` reservas e o resto recebe **409** `slot_unavailable`.
- **Expediente**: com expediente cadastrado, a reserva precisa caber inteira num intervalo do dia (ou da exceção da data), fora de feriado → senão **422** `outside_hours`. **Recurso sem expediente** (como o Torque e o controlador_agendas criam) aceita qualquer horário: o sistema de origem cuida do horário de funcionamento e a agenda garante a capacidade; exceções cadastradas na data continuam valendo.
- **Bloquear**: criar ou apagar exceção, trocar o expediente, desativar e cadastrar feriado seu esperam a reserva em andamento, então depois da resposta `GET /v1/bookings` já mostra tudo o que entrou antes do bloqueio e nada novo entra.
- **Passado**: criar ou mover para um horário que começou há mais de 5 minutos → **422** `booking_in_past`. A capacidade e o "ativo" do recurso são relidos depois da trava do recurso, então uma mudança feita enquanto a reserva esperava já vale.
- **Chave dev** (`ag_dev_matheus_123`): em `APP_ENV=production` nunca autentica, mesmo que exista no banco.
- **Mover** (`PATCH`) segue as mesmas regras, pode trocar de recurso e não conflita com o próprio horário; se o destino estiver ocupado, a reserva original fica como estava. Reserva cancelada não muda (**409** `booking_cancelled`).
- `external_ref` é a referência no sistema de origem (`controlador_agendas:appointment:123`), usada para achar reservas pela listagem.

### Webhooks

Eventos: `booking.created`, `booking.moved` (mudou horário ou recurso), `booking.cancelled` (só na primeira vez) e `booking.reminder`. O evento é gravado **na mesma transação** da reserva: pedido recusado (409/422) não gera evento.

```http
POST /agenda HTTP/1.1
X-Agenda-Event: booking.created
X-Agenda-Delivery: 5f0c…
X-Agenda-Signature: t=1795528800,v1=3a9f…
traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-b7ad6b7169203331-01

{"id":"5f0c…","type":"booking.created","created_at":"2027-05-24T12:00:00.123456Z",
 "data":{"id":"…","resource_id":"…","starts_at":"2027-05-24T09:00:00-03:00","ends_at":"…","status":"confirmed","external_ref":"torque:workshop:1:bay:1","metadata":{}}}
```

- **Assinatura**: `v1 = HMAC-SHA256(secret, "<t>.<corpo cru>")` em hex; recuse `t` com mais de 5 minutos de diferença. É o formato que o `WebhookSignature` do Torque já confere.
- **Entrega**: resposta 2xx confirma; qualquer outra coisa (ou rede) tenta de novo em 30 s, 1 min, 2 min… (dobra, teto 6 h), até 8 tentativas → `failed`. Entregas saem em paralelo, no máximo 5 ao mesmo tempo por webhook: um receptor que não responde atrasa as dele, e os outros vêm primeiro na próxima vaga (são 50 por processo; com todas presas em receptores mudos, a espera é de até 10 s). Ordene pelo `created_at` do evento e deduplique pelo `id`.
- **Lembretes**: cada recurso tem `reminder_offsets` (minutos antes do início, padrão `[1440]` = 24 h; até 5 valores de 5 min a 30 dias; `[]` desliga). Quando a reserva confirmada entra na antecedência, sai **um** `booking.reminder` com `data.reminder_offset_minutes`. Mover a reserva gera o lembrete do novo horário; cancelada não lembra — nem quando o cancelamento acontece no mesmo instante da busca (a reserva fica travada até o lembrete ser gravado). A busca roda a cada `REMINDERS_POLL_MS` (padrão 30 s) e a chave (reserva, antecedência, horário) impede repetição mesmo com várias instâncias.
- **Anti-SSRF**: em produção a URL precisa ser `https` e resolver só para IPs públicos; o IP conferido é o mesmo usado na conexão (sem DNS rebinding). Fora de produção, receptor local é aceito (`WEBHOOKS_ALLOW_PRIVATE`). Como a API roda em container, `localhost` é o próprio container: para um receptor no seu PC use `http://host.docker.internal:<porta>/...` (funciona no Docker Desktop e, pelo `extra_hosts` do compose, no Docker Engine do WSL).

**Idempotency-Key** (1–200 caracteres ASCII visíveis, por cliente): o mesmo pedido com a mesma chave devolve **200** com o mesmo corpo e o cabeçalho `Idempotent-Replayed: true`; a mesma chave com outro corpo → **422** `idempotency_key_reused`. Se a operação falhar, a chave fica livre para nova tentativa. A garantia vale por 24 h (`IDEMPOTENCY_TTL_HOURS`); depois disso a chave é apagada por uma varredura periódica e pode ser reutilizada.

### Erros

Todo erro é `application/problem+json`:

```json
{ "type": "about:blank", "title": "Não foi possível processar", "status": 422, "code": "overlapping_intervals",
  "detail": "weekday 1: os intervalos se sobrepõem.", "intervals": [{"start":"08:00","end":"12:00"},{"start":"11:00","end":"14:00"}],
  "error": { "code": "overlapping_intervals", "message": "weekday 1: os intervalos se sobrepõem." } }
```

| HTTP | `code` | Quando |
|---|---|---|
| 400 | `invalid_request` | Corpo/consulta fora do formato (lista em `errors[{field, message}]`) |
| 400 | `invalid_idempotency_key`, `invalid_cursor` | Cabeçalho ou cursor inválido |
| 401 | `unauthorized` | Sem chave, chave inválida ou desativada |
| 403 | `forbidden` | Falta o escopo (`requiredScope`) |
| 404 | `resource_not_found`, `booking_not_found`, `webhook_not_found`, `exception_not_found`, `holiday_not_found` | Não existe ou é de outro cliente |
| 409 | `external_ref_taken` | Já há recurso com esse `external_ref` (`resource_id` aponta qual) |
| 409 | `exception_exists`, `holiday_exists` | Já há exceção (ou feriado do cliente) nessa data |
| 409 | `slot_unavailable` | Horário lotado no recurso (`resource_id` aponta qual) |
| 409 | `booking_cancelled` | Tentativa de mover reserva cancelada |
| 422 | `overlapping_intervals`, `invalid_interval`, `invalid_exception`, `idempotency_key_reused` | Regra violada |
| 422 | `invalid_range` | Em `availability`: `to` antes de `from` ou mais de 62 dias; em reservas: fim antes do início ou mais de 24 horas |
| 422 | `window_too_large` | Em `availability`: a janela teria mais de 5.000 horários livres (ex.: 62 dias em grade de 5 min); consulte um período menor ou uma duração maior |
| 422 | `insecure_webhook_url`, `webhook_url_not_allowed` | Webhook em produção sem https ou apontando para rede privada |
| 422 | `outside_hours`, `resource_inactive` | Reserva fora do expediente/feriado/dia fechado, ou recurso desativado |
| 422 | `booking_in_past` | Criar ou mover para um horário que começou há mais de 5 minutos |
| 422 | `holiday_driver_disabled`, `holiday_calendar_not_found` | `holiday_calendar` sem `HOLIDAY_DRIVER=calendario-api`, ou calendário próprio que não existe no serviço |
| 503 | `holiday_provider_unavailable` | Não deu para conferir o `ca:<id>` no calendario-api ao criar/alterar o recurso |

## Observabilidade

- **Rastreio W3C**: toda requisição aceita o cabeçalho [`traceparent`](https://www.w3.org/TR/trace-context/) (inválido ou ausente → rastreio novo) e abre um trecho próprio. Todas as linhas de log da requisição (JSON do pino) trazem `trace_id` e `span_id`; o rastreio da última mudança fica em `bookings.traceparent` e o de cada evento em `webhook_deliveries.traceparent`. Cada tentativa de entrega de webhook é um trecho filho, vai no cabeçalho `traceparent` e gera a linha `webhook entregue` / `falha ao entregar webhook` com o mesmo `trace_id` (sem URL nem segredo). Lembretes abrem rastreio próprio (linha `lembrete emitido`). Um 500 devolve `trace_id` no corpo para achar o erro no log. O `tracestate` ainda não é repassado.
- **Métricas Prometheus**: `GET /metrics` num listener separado, ligado por `METRICS_ADDR` (`:9464`, `127.0.0.1:9464`; vazio = desligado). No compose ele fica em `:9464` só na rede interna, sem porta publicada; a API pública responde 404 em `/metrics`. Séries:

| Métrica | Rótulos | O que mede |
|---|---|---|
| `agenda_bookings_total` | `operation` (create, update, cancel), `result` (ok, replayed, already_cancelled ou o `code` do erro, ex.: `slot_unavailable`) | Pedidos de reserva por resultado |
| `agenda_http_request_duration_seconds` | `method`, `route` (modelo, ex.: `/v1/bookings/:id`; sem rota = `other`), `status_code` | Latência por rota |
| `agenda_webhook_queue` | `state` (due, scheduled) | Entregas pendentes no banco (cache de 5 s, prazo de 1,5 s; `scheduled` inclui as em andamento). Toda réplica vê o mesmo valor: use `max`, não `sum` |
| `agenda_webhook_queue_oldest_due_seconds`, `agenda_webhook_queue_up` | — | Espera da vencida mais antiga; 0 se a leitura da fila falhou |
| `agenda_webhook_delivery_attempts_total`, `agenda_webhook_delivery_duration_seconds` | `event`, `result` (delivered, retry, failed) | Tentativas de entrega |
| `agenda_webhook_deliveries_in_flight`, `agenda_reminders_emitted_total` | — | Entregas em andamento no processo; lembretes emitidos |
| `agenda_process_*`, `agenda_nodejs_*` | — | CPU, memória, event loop e GC do processo |

Nenhum rótulo leva id de cliente, chave, recurso, reserva, `external_ref` ou dado pessoal.

```bash
docker compose exec api node -e "fetch('http://127.0.0.1:9464/metrics').then((r) => r.text()).then(console.log)"
```

## Imagem Docker

A cada push na `main` com o CI verde, a imagem é publicada no GitHub Container Registry (quando a variável de repositório `GHCR_PUBLISH` está como `true`):

```bash
docker pull ghcr.io/matheus-henrique-santos/agenda-api:latest      # última da main
docker pull ghcr.io/matheus-henrique-santos/agenda-api:sha-<curto> # fixa num commit (recomendado em outro projeto)
```

Para usar em outro `compose.yaml`, troque o `build: .` do serviço `api` por `image: ghcr.io/matheus-henrique-santos/agenda-api:sha-<curto>` e mantenha as mesmas variáveis de ambiente do [`compose.yaml`](compose.yaml) deste repositório. A imagem roda como usuário não-root e traz o rótulo `org.opencontainers.image.revision` com o commit de origem.

## Desenvolvimento

```bash
npm ci
npm run typecheck
npm test          # unitários + integração (Testcontainers sobe um PostgreSQL 17; precisa de Docker)
```

O CI roda tipos, testes, auditoria, ShellCheck/PSScriptAnalyzer/Pester dos scripts e um smoke com `./dev.sh up` exatamente como no PC.

## Roadmap

- [x] A — chave de API, recursos, expediente e exceções, scripts de 1 comando
- [x] B — feriados nacionais/estaduais/do cliente (Páscoa, Carnaval, Corpus Christi) e disponibilidade
- [x] C — reservas com capacidade e sem sobreposição sob concorrência (mover, cancelar, listar)
- [x] D1 — webhooks assinados (HMAC) das reservas, com reentrega e anti-SSRF
- [x] D2 — lembretes (`booking.reminder`) por antecedência do recurso
- [x] E1 — OpenAPI 3.1 + Swagger UI (`/docs`)
- [x] E2a — SDK TypeScript sem dependências ([sdk/typescript](sdk/typescript/README.md)) com `verifyWebhook`
- [x] E2b — pacote Laravel 12/13 ([sdk/laravel](sdk/laravel/README.md)): cliente com retentativa segura e middleware `agenda.webhook`
- [x] F — `holiday_calendar` por recurso via calendario-api (national, banking ANBIMA, calendário próprio), cache por ETag e fail-open
- [x] G — rastreio W3C (`traceparent` no log, na reserva e no webhook) e métricas Prometheus em listener separado

## Licença

MIT
