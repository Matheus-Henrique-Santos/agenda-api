# agenda-api

[![CI](https://github.com/Matheus-Henrique-Santos/agenda-api/actions/workflows/ci.yml/badge.svg)](https://github.com/Matheus-Henrique-Santos/agenda-api/actions/workflows/ci.yml)

API de agenda plugável: **recursos** (profissional, box de oficina, sala), **expediente semanal**, **exceções por data**, feriados brasileiros, disponibilidade e reservas sem sobreposição. Feita para vários sistemas usarem a mesma agenda — hoje o Torque (oficina, Laravel) e o ZenFisio (clínica, NestJS) já têm adaptador para ela.

**Decisões em 5 linhas**

1. Node 24 + TypeScript + Fastify 5 + zod 4; PostgreSQL 17 é a fonte da verdade (concorrência resolvida no banco, sem Redis).
2. Multi-cliente por chave de API `ag_…` (só o SHA-256 fica no banco), com escopos; recurso de outro cliente responde **404**.
3. `Idempotency-Key` em todo POST: a chave é reservada no banco antes da operação, então repetir (mesmo ao mesmo tempo) devolve o mesmo resultado.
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
./dev.sh            # sobe   (também: down, reset, logs, status)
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
```

Chave para outro sistema (mostrada uma única vez):

```bash
docker compose exec api node dist/cli.js create-client --name Torque --scopes resources:read,resources:write,bookings:read,bookings:write
```

## API (v1)

Autenticação: `Authorization: Bearer ag_…`. JSON em snake_case. Escopos: `resources:read`, `resources:write`, `bookings:read`, `bookings:write`, `webhooks:manage`, `admin` (vale todos).

| Método | Rota | O que faz |
|---|---|---|
| `GET` | `/health` | Saúde (PostgreSQL), sem chave |
| `GET` | `/v1/me` | Cliente da chave e escopos |
| `POST` | `/v1/resources` | Cria recurso `{name, external_ref?, capacity?=1, timezone?=America/Sao_Paulo, uf?, slot_minutes?=15, closed_on_optional_holidays?=false}` → **201** `{id, …}` |
| `GET` | `/v1/resources` | Lista paginada (`?external_ref=`, `?active=`, `?limit=1..100`, `?cursor=`) → `{data, next_cursor}` |
| `GET` / `PATCH` | `/v1/resources/{id}` | Lê / altera só os campos enviados |
| `DELETE` | `/v1/resources/{id}` | Desativa (não apaga) → 204 |
| `GET` / `PUT` | `/v1/resources/{id}/hours` | Expediente semanal; `PUT` substitui tudo: `{hours: [{weekday 0–6 (0 = domingo), start "HH:MM", end "HH:MM"}]}` |
| `GET` | `/v1/resources/{id}/exceptions` | Exceções por data (`?from=AAAA-MM-DD&to=…`) |
| `POST` | `/v1/resources/{id}/exceptions` | `{date, closed: true}` (dia fechado) **ou** `{date, intervals: [{start, end}]}` (horário especial), `reason?` → 201 |
| `DELETE` | `/v1/resources/{id}/exceptions/{exceptionId}` | Remove a exceção → 204 |
| `GET` | `/v1/holidays?year=2027&uf=SP` | Feriados do ano: `{data: [{date, name, type: national\|optional\|state\|client}]}` |
| `POST` / `DELETE` | `/v1/holidays`, `/v1/holidays/{id}` | Feriados do cliente (municipais, recesso): `{date, name, recurring?}` — `recurring` repete todo ano |
| `GET` | `/v1/availability?resource&from&to&duration` | Horários livres: `{data: [{starts_at, ends_at}]}` (ISO-8601 com o deslocamento do fuso do recurso) |

### Feriados e disponibilidade

- **Nacionais** (fixos + Sexta-feira Santa) fecham todos os recursos; Dia da Consciência Negra (20/11) é nacional desde 2024.
- **Pontos facultativos** (Carnaval segunda e terça, Corpus Christi) só fecham o recurso com `closed_on_optional_holidays: true`.
- **Estaduais**: datas fixas da UF do recurso (`uf`). Os móveis vêm da Páscoa (algoritmo de Meeus), sem tabela por ano.
- **Do cliente**: valem para todos os recursos dele (feriado municipal, recesso).
- `availability`: `from` e `to` são instantes ISO-8601 com fuso (ex.: `2027-05-24T00:00:00-03:00`), no máximo 62 dias; `duration` em minutos (5–1440). Os inícios seguem a grade do recurso (`slot_minutes`, contada da meia-noite local), cabem inteiros num intervalo do expediente do dia (ou da exceção da data) e respeitam a capacidade.

**Idempotency-Key** (1–200 caracteres ASCII visíveis, por cliente): o mesmo pedido com a mesma chave devolve **200** com o mesmo corpo e o cabeçalho `Idempotent-Replayed: true`; a mesma chave com outro corpo → **422** `idempotency_key_reused`. Se a operação falhar, a chave fica livre para nova tentativa.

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
| 404 | `resource_not_found`, `exception_not_found`, `holiday_not_found` | Não existe ou é de outro cliente |
| 409 | `external_ref_taken` | Já há recurso com esse `external_ref` (`resource_id` aponta qual) |
| 409 | `exception_exists`, `holiday_exists` | Já há exceção (ou feriado do cliente) nessa data |
| 422 | `overlapping_intervals`, `invalid_interval`, `invalid_exception`, `idempotency_key_reused` | Regra violada |
| 422 | `invalid_range` | Em `availability`: `to` antes de `from` ou mais de 62 dias |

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
- [ ] C — reservas com capacidade e sem sobreposição sob concorrência
- [ ] D — webhooks assinados (HMAC) e lembretes
- [ ] E — OpenAPI 3.1 + Swagger UI, SDK TypeScript e pacote Laravel

## Licença

MIT
