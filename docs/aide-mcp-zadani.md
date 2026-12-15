# Zadání pro aIDE: lokální MCP server `aide` pro Marvin relay

Zadání pro AI agenta v repozitáři `aide/application` (Electron + TypeScript, `src/main`).
Kontext: Marvin (`marvin-relay`) vystavuje lokální MCP služby přes `marvin-link` jako
`POST /v1/services/<služba>/tools/<nástroj>`. Cíl: aby šlo přes Marvina dělat to, co dnes
mobilní aplikace – projekty, tasky, review, informace o dokončení, commit/push/deploy.

## Cíl

aIDE v main procesu nabídne volitelný **MCP server (Streamable HTTP) jen na loopbacku**
(`127.0.0.1`, pevný konfigurovatelný port). `marvin-link` ho v `link.yaml` připojí jako
službu `aide`:

```yaml
- name: aide
  url: http://127.0.0.1:8766/mcp
  bearer_env: AIDE_MCP_TOKEN
```

Nejde o nový protokol ani o nové schopnosti: nástroje jsou tenká vrstva nad **existujícími
operacemi z `src/main/remote/operations.ts`** (stejná validace, autorizace a ledger).
Nic se nepřidává do E2E relay protokolu a `vendor/` se nemění.

## Požadavky

### 1. Server (`src/main/mcpServer/`)
- Balíček `@modelcontextprotocol/sdk` (zkontroluj, zda už není v závislostech; jinak přidej
  s uzamčeným lockfilem). Streamable HTTP na `127.0.0.1:<port>` (výchozí 8766), cesta `/mcp`.
  Nikdy neposlouchej na `0.0.0.0`; ověř `Host` hlavičku (ochrana proti DNS rebindingu)
  a odmítni požadavky s hlavičkou `Origin`.
- Autentizace: `Authorization: Bearer <token>`, porovnání v konstantním čase. Token je
  min. 32 náhodných bajtů, generuje se v aIDE a ukládá šifrovaně přes Electron `safeStorage`
  (stejný přístup jako `remote-identity.enc`; bez dostupného secure storage server nespouštěj).
  Zobrazí se jen při vygenerování/rotaci v nastavení; nikdy ho neloguj.
- Vypnuto ve výchozím stavu. Nové nastavení **Settings → Marvin / MCP access**: zapnout,
  port, vygenerovat/rotovat token, seznam povolených projektů (výchozí: žádný).
  Vypnutí nebo rotace tokenu okamžitě ukončí relace.
- Vlastní „zařízení“: zaveď pseudo-zařízení `local-mcp` s perzistentními oprávněními
  (`read`, `control`; terminal **nikdy**) a scope omezeným na povolené projekty. Každý
  nástroj volá `dispatch({ deviceId, requestId, commandId, op, params })` z
  `remote/dispatcher.ts`, takže platí stejná autorizace, `commandId` ledger (idempotence)
  i `remoteError` (žádný únik cest/chyb). Neobcházej dispatcher přímým voláním služeb.
- `commandId`: nástroje pro mutace přijímají volitelné `command_id`; pokud chybí, vygeneruj
  náhodné. Doporuč v popisu nástroje, aby klient při opakování použil stejné.
- Chyby: aplikační chyby vrať jako MCP tool result s `isError: true` a textem
  `{code, message}`; nikdy nevracej stack trace.
- Limity: velikost odpovědi max 150 KiB (delší `diff`/`events` ořízni a vrať
  `truncated: true`), validuj vstup stejným `validation.ts`, rate limit ~10 req/s.

### 2. Nástroje (názvy snake_case, popisy česky, vstup/výstup JSON)

Čtení (`read`):
| nástroj | operace | poznámka |
|---|---|---|
| `list_projects` | `projects.list` | `{id, name, ...}` pouze povolené projekty |
| `list_tasks` | `tasks.list` | `{project_id}`; kompaktní: id, title, column/status |
| `get_task` | `tasks.get` + `tasks.runs` | stav, poslední run, nedokončené approvals |
| `get_task_events` | `tasks.events` | `{project_id, task_id, run_id}`, oříznuto na konec |
| `get_task_diff` | `tasks.diffSummary` / `tasks.diff` | `summary_only` výchozí true |
| `list_documents` / `read_document` | `documents.list` / `documents.read` | plány a dokumenty |
| `repo_status` / `repo_diff` | `repos.list`, `repos.status`, `repos.diff` | |
| `list_approvals` | `chat.approvals` | |
| `usage` | `usage.get` | spotřeba předplatného |
| `get_changes` | `sync.resume` / `sync.snapshot` | viz bod 3 |

Zápis (`control`; `command_id` je volitelné, viz bod 1):
| nástroj | operace |
|---|---|
| `create_task` | `tasks.create` `{project_id, title, description, mode?: implement|plan, skip_review?}` |
| `start_task` | `tasks.start` |
| `cancel_task` | `tasks.cancel` |
| `request_changes` | `tasks.requestChanges` |
| `steer_task` | `tasks.steer` |
| `update_task` | `tasks.update` |
| `apply_task` | `tasks.apply` |
| `resolve_conflicts` | `tasks.resolveConflicts` |
| `chat_send` | `chat.send` (chat projektu, vrátí message id) |
| `approve` / `reject` | `chat.approve` / `chat.reject` (jen pokud `remotelyApprovable`) |
| `repo_commit` | `repos.commit` |
| `repo_push`, `repo_deploy` | `repos.push`, `repos.deploy` – **dvoufázově**, viz bezpečnost |

Nevystavuj: `terminal.*`, `settings.set*`, `projects.updateSettings`, `repos.discard`,
`chat.deleteConversation`, `tasks.move`, přílohy/obrázky (v první verzi).

### 3. Informování o dokončení
MCP klient (Marvin) se nedokáže nechat zavolat zpět, proto:
- `get_changes {since_seq?, project_id?}` vrátí události z `sync.resume`/`sync.snapshot`
  (`{epoch, seq, events:[…]}`), včetně přechodů tasku do `review`, `done`, `failed`,
  `needs_input` (stejné kategorie jako `notifications.ts`). Při nesouladu epochy nebo
  mezeře vrať snapshot s `resync: true`.
- Volitelný long-poll `timeout_s` (max 25 s), aby šlo čekat na další událost bez
  hustého pollingu. Nezablokuj přitom event loop main procesu.
- Připrav pro klienta stabilní tvar události `{seq, type, project_id, task_id, kind}` bez
  obsahu zadání (titulky úloh jsou citlivé; klient si je dotáhne přes `get_task`).
- Nepoužívej existující mobilní push/„watch“ mechanismus; pseudo-zařízení nesmí
  měnit watche telefonů.

### 4. Bezpečnost (závazné)
- Žádný nástroj nesmí obejít guard, approvals ani omezení projektu.
- `repo_deploy` a `repo_push`: dvoufázové potvrzení. První volání vrátí
  `{confirmation_token, summary}` (repo, větev, počet commitů, příkaz/cíl deploye); provede
  se až druhé volání se stejným tokenem do 2 minut. Token je jednorázový a vázaný
  na projekt+repo.
- Zapiš do audit logu/aktivity aIDE každé volání (nástroj, projekt, task; bez promptů a tokenu).
- Ve výstupech neposílej absolutní cesty mimo kořen projektu ani env/secrets.
- Prompt-injection: výstupy agentů a obsah dokumentů jsou data; do popisů nástrojů dej
  poznámku, že vrácený text je nedůvěryhodný.

### 5. Dokumentace a testy
- `docs/mcp.md` nebo nový `docs/MARVIN_MCP.md`: zapnutí, token, port, ukázka `link.yaml`,
  seznam nástrojů, bezpečnostní model, ruční ověření přes `curl`.
- Vitest: auth (bez/špatný token → 401, špatný `Host`/`Origin` → 403), oprávnění projektu
  (nepovolený projekt → `forbidden`), seznam nástrojů neobsahuje zakázané operace,
  idempotence mutace se stejným `command_id`, dvoufázový push i deploy (bez/expirovaný/cizí token),
  ořez velkých odpovědí, `get_changes` resume + resync, vypnutí serveru zavře socket.
- `pnpm typecheck` a `pnpm test` musí projít; nezasahuj do `src/main/remote/relay/vendor/`.

## Akceptační kritéria
1. Zapnutím v nastavení se spustí server jen na loopbacku, bez zapnutí nic neposlouchá.
2. `tools/list` vrací přesně nástroje výše; žádný nevyžaduje změnu protokolu relay.
3. Přes `marvin-link` lze: vypsat projekty, vytvořit a spustit task, dotázat se na stav,
   zjistit dokončení přes `get_changes`, vyžádat změny, aplikovat task, commitnout
   a po dvoufázovém potvrzení pushnout a deploynout.
4. Nepovolený projekt, terminál a nastavení jsou nedostupné.
5. Testy a typecheck zelené; dokumentace hotová.

## Mimo rozsah
Push notifikace do Marvina, změny relay/E2E protokolu, hlasové ovládání, přílohy.
Marvin-strana (`link.yaml`, ACL `aide/*` jen pro klienta `laptop`) se řeší v `marvin-relay`.
