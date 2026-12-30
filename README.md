# 📣 Publicador EI — breieros-social

Publicador próprio para vários perfis em redes sociais, com um worker automático de comentários e mensagens. Usa as APIs oficiais **Meta Graph API** e **YouTube Data API v3**.

## ✨ O que ele faz

- 📘 **Facebook:** publica Reels, lê e responde comentários de posts e Reels, e lê e responde mensagens do Messenger.
- ▶️ **YouTube:** publica Shorts (com upload retomável) e lê e responde comentários. Cada perfil tem sua própria autorização OAuth.
- 📸 **Instagram:** mostra a conta profissional vinculada a cada Página no comando `pages`. O campo `instagram` de `accounts.json` guarda esses dados.
- 🤖 **Respostas automáticas:** aplica regras por palavra-chave, pode enviar uma mensagem privada a partir de um comentário do Facebook e encaminha o restante para uma fila de escalação, opcionalmente por HTTP.
- 🧪 **Simulação:** `--dry-run` permite conferir publicações e respostas antes de executá-las.
- 🌐 **CLI e servidor HTTP local:** use pelo terminal ou integre com seus próprios bots e scripts.

> ⚠️ **Limitações desta versão:** a publicação de posts no Feed do Facebook e a publicação de Reels, Feed e Carrosséis no Instagram **ainda não estão implementadas**. O worker também ainda não lê comentários nem mensagens do Instagram. Hoje, `publish` aceita os destinos `facebook` (Reels) e `youtube` (Shorts).

## ✅ Requisitos

- **Node.js 20 ou superior.** Nenhum `npm install` é necessário: o projeto usa somente módulos nativos do Node.js.
- Uma Página do Facebook e/ou um canal do YouTube.
- Credenciais criadas por você na Meta e/ou no Google Cloud.

```bash
node --version
```

Você pode rodar os testes imediatamente, sem nenhuma credencial:

```bash
npm test
```

## 📘 1. Configurar a Meta (Facebook e Instagram)

1. Acesse o [Meta Business Suite](https://business.facebook.com/) e crie ou abra seu **portfólio empresarial (Business Portfolio)**. Adicione a ele as Páginas do Facebook que você administra e, se quiser, as contas profissionais do Instagram vinculadas a essas Páginas.
2. Em [Meta for Developers](https://developers.facebook.com/apps/), crie um aplicativo do tipo **Business** (ou com os casos de uso equivalentes para gerenciar Páginas, Messenger e Instagram) e vincule-o ao seu portfólio.
3. Adicione ao aplicativo as permissões listadas abaixo. A interface da Meta muda com frequência; procure em **Casos de uso** ou **Permissões e recursos**.
4. Nas configurações do portfólio, abra **Usuários → Usuários do sistema** e crie um **System User**, por exemplo `meu-publicador`.
5. Atribua ao System User acesso às **Páginas**, ao **aplicativo** e, se aplicável, às **contas do Instagram**.
6. Clique em **Gerar token**, selecione seu aplicativo, escolha expiração **Nunca** e marque as 10 permissões abaixo.
7. Copie o token diretamente para o arquivo `.env.local`, no campo `META_SYSTEM_USER_TOKEN`. Não compartilhe nem versione esse valor.

| Permissão | Uso |
|---|---|
| `pages_show_list` | Listar as Páginas acessíveis |
| `pages_read_engagement` | Ler conteúdo e engajamento das Páginas |
| `pages_read_user_content` | Ler comentários de usuários nos posts |
| `pages_manage_posts` | Publicar nas Páginas |
| `pages_manage_engagement` | Responder comentários |
| `pages_messaging` | Ler e enviar mensagens do Messenger |
| `instagram_basic` | Identificar a conta profissional do Instagram |
| `instagram_content_publish` | Opcional nesta versão; necessária para futuras publicações no Instagram |
| `instagram_manage_comments` | Opcional nesta versão; comentários do Instagram |
| `instagram_manage_messages` | Opcional nesta versão; mensagens do Instagram |

O Publicador EI obtém o token de cada Página automaticamente a partir do token do System User. Mesmo um token sem expiração pode deixar de funcionar se for revogado ou se o acesso aos ativos for removido. Para usar o aplicativo com contas de outras empresas, a Meta pode exigir análise do aplicativo.

Depois de configurar os arquivos locais, rode:

```bash
node src/cli.js pages
```

O comando lista os IDs e nomes das Páginas, sem mostrar tokens. Copie o `id` da Página para `facebook.page_id`.

## ▶️ 2. Configurar o Google Cloud (YouTube)

1. Acesse o [Google Cloud Console](https://console.cloud.google.com/) e crie um projeto.
2. Na **Biblioteca de APIs**, ative a **YouTube Data API v3**.
3. Configure a **tela de consentimento OAuth** (Google Auth Platform). Adicione sua conta Google como usuário de teste, caso o público seja externo.
4. Em **Clientes OAuth**, crie um cliente do tipo **App para computador (Desktop app)**.
5. Baixe o JSON e salve como `credentials/google_client_secret.json`, dentro da pasta do projeto.
6. Cadastre seu perfil em `accounts.json` (veja abaixo) e autorize o canal:

```bash
node src/cli.js auth-channel meu-perfil
```

7. No navegador, escolha o canal correto e conceda as permissões. O comando mostra o `channel_id`; copie-o para `youtube.channel_id`.
8. Repita a autorização para cada canal.

Use `--no-open` para abrir manualmente o link exibido no terminal. A autorização salva um refresh token em `tokens/<perfil>.youtube.json`, e o acesso é renovado automaticamente.

**Escopos solicitados:** `youtube.upload`, `youtube.force-ssl` e `youtube.readonly`.

> Se o aplicativo OAuth estiver em modo **Testing**, o Google normalmente expira os refresh tokens em **7 dias**. Para uso contínuo, publique o aplicativo (ou use público interno, quando disponível). Projetos de API ainda não auditados podem ter uploads restritos a vídeos privados pelo YouTube.

## ⚙️ 3. Configurar `.env.local` e `accounts.json`

Linux/macOS:

```bash
cp .env.example .env.local
cp accounts.example.json accounts.json
mkdir -p credentials
```

Windows (PowerShell):

```powershell
Copy-Item .env.example .env.local
Copy-Item accounts.example.json accounts.json
New-Item -ItemType Directory -Force credentials
```

Edite `.env.local`:

```dotenv
META_SYSTEM_USER_TOKEN=seu_token_aqui
META_GRAPH_VERSION=v21.0
GOOGLE_CLIENT_SECRET_PATH=./credentials/google_client_secret.json
PORT=3847
BREIEROS_SOCIAL_HOST=127.0.0.1
BREIEROS_SOCIAL_HTTP_TOKEN=
```

| Variável | Descrição |
|---|---|
| `META_SYSTEM_USER_TOKEN` | Token do System User da Meta |
| `META_GRAPH_VERSION` | Versão da Graph API (padrão `v21.0`). Confira se a versão continua disponível e atualize quando necessário |
| `GOOGLE_CLIENT_SECRET_PATH` | Caminho do JSON OAuth. Caminhos relativos partem da raiz do projeto |
| `PORT` | Porta do servidor HTTP. O exemplo usa `3847`; se nenhuma porta for definida, usa `8787` |
| `BREIEROS_SOCIAL_HOST` | Interface do servidor; mantenha `127.0.0.1` para acesso apenas local |
| `BREIEROS_SOCIAL_HTTP_TOKEN` | Opcional, mas recomendado. Exige o cabeçalho `Authorization: Bearer <valor>` em todas as rotas HTTP |

O código lê **`.env.local`** na raiz do projeto. Variáveis já definidas no ambiente têm prioridade. Por compatibilidade, também são aceitos `GOOGLE_CLIENT_SECRETS_PATH` e `BREIEROS_SOCIAL_PORT`; os nomes do `.env.example` têm preferência.

Outras variáveis opcionais permitem mudar onde os dados locais ficam: `BREIEROS_SOCIAL_ACCOUNTS`, `BREIEROS_SOCIAL_TOKENS_DIR`, `BREIEROS_SOCIAL_HISTORY` e `BREIEROS_SOCIAL_STATE_DIR`.

### 👥 Perfis e respostas automáticas

Edite `accounts.json` com base em [`accounts.example.json`](accounts.example.json). O exemplo contém um perfil fictício, `meu-perfil`. Para adicionar outros perfis, duplique esse objeto dentro de `avatars` e dê a ele outro identificador em minúsculas (letras, números e hífens).

- **`enabled`:** `false` desativa o perfil.
- **`facebook`, `instagram`, `youtube`:** identificadores de cada plataforma. Se não usar uma plataforma, pode remover o bloco ou definir `facebook.page_id` / `youtube.channel_id` como `null`.
- **`pilots`:** publicações reutilizáveis, com caminho do vídeo, título e descrição. É opcional; ajuste ou remova conforme precisar.
- **`auto_reply.enabled`:** começa como `false`. Ative somente depois de revisar as regras.
- **`comment_rules`:** a primeira regra que corresponder é aplicada.
  - `match`: `"word"` (palavra ou expressão inteira) ou `"substring"` (trecho). A comparação ignora maiúsculas e minúsculas.
  - `keywords`: lista de palavras-chave.
  - `reply_comment`: resposta pública.
  - `yt_reply_comment`: resposta específica para o YouTube (opcional).
  - `send_dm` e `dm_text`: enviam também uma mensagem privada no Facebook. Exigem `reply_comment` preenchido.
- **`dm_rules`:** regras para mensagens do Messenger, com `keywords` e `reply_dm`.
- **`fallback`: `"escalate_to_bot"`:** itens sem correspondência são encaminhados para a fila de escalação. Esse comportamento é o padrão do worker.
- **`escalation.endpoint`:** URL HTTP(S) que recebe cada item escalado via `POST` com JSON. Use `null` para herdar `defaults.escalation.endpoint`; se ambos forem `null`, o item fica apenas na fila local.

As mensagens do Messenger devem respeitar as políticas da Meta, incluindo a janela de atendimento de 24 horas. Nunca coloque tokens no `accounts.json`.

### 📨 Fila de escalação

Cada item escalado é gravado em `state/escalations.jsonl` com status `pending`. O mesmo objeto é enviado ao endpoint configurado:

```json
{
  "status": "pending",
  "logged_at": "2026-01-01T12:00:00.000Z",
  "avatar": "meu-perfil",
  "platform": "facebook",
  "kind": "comment",
  "item_id": "ID_DO_COMENTARIO",
  "object_id": "ID_DO_POST",
  "author": "Pessoa Exemplo",
  "author_id": "ID_DO_AUTOR",
  "text": "Como posso participar?",
  "timestamp": "2026-01-01T11:59:00.000Z",
  "reason": "no_rule_match",
  "endpoint_status": "pending_post"
}
```

O receptor pode responder usando os comandos `reply-comment` e `send-dm` ou as rotas HTTP correspondentes. Responder por esses meios marca a escalação como `replied`. O envio ao endpoint é feito uma única vez; se falhar, o item continua disponível na fila local para tratamento manual. O webhook não envia um cabeçalho de autenticação, portanto use um receptor local ou protegido pela sua infraestrutura.

## 💻 4. Comandos principais

Execute na pasta do projeto:

```bash
# Conferir a configuração
node src/cli.js health
node src/cli.js accounts
node src/cli.js pages

# Autorizar o canal do YouTube de um perfil
node src/cli.js auth-channel meu-perfil

# Simular uma publicação
node src/cli.js publish --avatar meu-perfil --video ./videos/meu-video.mp4 --targets facebook,youtube --title "Meu vídeo" --description "Descrição do vídeo #Shorts" --dry-run

# Publicar de verdade (YouTube como não listado)
node src/cli.js publish --avatar meu-perfil --video ./videos/meu-video.mp4 --targets facebook,youtube --title "Meu vídeo" --description "Descrição do vídeo" --tags dicas,tutorial --privacy unlisted

# Publicar um item salvo em pilots
node src/cli.js pilot meu-perfil PILOTO-01 --dry-run

# Simular e depois executar um ciclo do worker
node src/cli.js worker --once --dry-run
node src/cli.js worker --once
node src/cli.js worker --once --avatar meu-perfil

# Ver itens encaminhados para resposta manual
node src/cli.js escalations --pending

# Responder um comentário
node src/cli.js reply-comment --avatar meu-perfil --platform facebook --id ID_DO_COMENTARIO --text "Obrigado pelo comentário!"
node src/cli.js reply-comment --avatar meu-perfil --platform youtube --id ID_DO_COMENTARIO --text "Obrigado por assistir!"

# Enviar mensagem pelo Messenger (use o author_id da escalação)
node src/cli.js send-dm --avatar meu-perfil --recipient ID_DO_DESTINATARIO --text "Olá! Como posso ajudar?"

# Iniciar o servidor HTTP local
node src/cli.js serve

# Histórico e status
node src/cli.js history --limit 20
node src/cli.js youtube-status meu-perfil
node src/cli.js help
```

Observações:

- Sem `--targets`, `publish` envia para Facebook **e** YouTube.
- A privacidade do YouTube pode ser `public`, `unlisted` ou `private`. Para ser um Short, use um vídeo vertical ou quadrado dentro dos limites de duração do YouTube.
- O `--dry-run` de publicação não chama as APIs de publicação, mas registra a simulação em `history.jsonl`.
- O `--dry-run` do worker lê os dados das plataformas, mas não responde nem grava estado.
- Na primeira execução, o worker processa os comentários e mensagens recentes que encontrar, inclusive os anteriores à ativação. Faça um `--dry-run` antes de ativá-lo.
- Os itens processados ficam em `state/processed.json` para evitar respostas duplicadas. Não apague esse arquivo durante o uso normal.

## 🌐 5. Servidor HTTP local

Com `.env.local` baseado no exemplo, o servidor fica em `http://127.0.0.1:3847`.

| Rota | Uso |
|---|---|
| `GET /health` | Estado do serviço |
| `GET /accounts` | Perfis cadastrados |
| `GET /history?avatar=meu-perfil&limit=20` | Histórico de publicações |
| `GET /escalations?avatar=meu-perfil` | Escalação pendente; adicione `&all=1` para ver todas |
| `POST /publish` | Publica ou simula uma publicação |
| `POST /worker/run` | Executa o worker; o padrão é simulação, e `"dry_run": false` executa de verdade |
| `POST /reply-comment` | `{"avatar","platform","id","text"}` |
| `POST /send-dm` | `{"avatar","recipient","text"}` |

```bash
curl -X POST http://127.0.0.1:3847/publish \
  -H "Content-Type: application/json" \
  -d '{"avatar":"meu-perfil","video_path":"./videos/meu-video.mp4","targets":["facebook"],"description":"Olá!","dry_run":true}'
```

Sem `BREIEROS_SOCIAL_HTTP_TOKEN`, qualquer processo local pode chamar o servidor. Defina esse token e não exponha a porta diretamente à internet.

## ⏰ 6. Agendar o worker a cada 5 minutos

O worker executa **um ciclo por chamada**. Use o agendador do sistema para repeti-lo.

### 🪟 Windows Task Scheduler

Abra o PowerShell e ajuste o caminho:

```powershell
$projeto = "C:\caminho\para\breieros-social"
$node = (Get-Command node).Source

$acao = New-ScheduledTaskAction -Execute $node -Argument "src\cli.js worker --once" -WorkingDirectory $projeto
$gatilho = New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 5)
$config = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable

Register-ScheduledTask -TaskName "Publicador-EI-Worker" -Action $acao -Trigger $gatilho -Settings $config
```

Para remover a tarefa:

```powershell
Unregister-ScheduledTask -TaskName "Publicador-EI-Worker" -Confirm:$false
```

### 🐧 Linux e macOS (cron)

Descubra os caminhos com `pwd` e `which node`, depois rode `crontab -e` e adicione:

```cron
*/5 * * * * cd /caminho/para/breieros-social && /usr/bin/node src/cli.js worker --once >> worker.log 2>&1
```

O próprio worker cria `state/worker.lock` para impedir dois ciclos simultâneos. Um bloqueio com mais de 10 minutos é considerado abandonado.

## 🗂️ Estrutura e segurança

```text
breieros-social/
├── src/
│   ├── cli.js              # linha de comando
│   ├── server.js           # servidor HTTP local
│   ├── publisher.js        # orquestração das publicações
│   ├── meta_client.js      # Meta Graph API
│   ├── youtube_client.js   # YouTube Data API e OAuth
│   ├── worker.js           # comentários, mensagens e escalação
│   ├── config.js           # leitura das contas e caminhos
│   ├── history.js          # histórico de publicações
│   └── env.js              # variáveis de ambiente e ocultação de segredos
├── tests/engine.test.mjs   # testes com APIs simuladas
├── accounts.example.json
├── .env.example
├── package.json
└── LICENSE
```

🔒 O `.gitignore` exclui `.env`, `.env.local`, `accounts.json`, `credentials/`, `tokens/`, `state/`, histórico e logs. Antes de cada commit, confira com `git status` o que será enviado. Se uma credencial vazar, revogue-a imediatamente.

## 🧪 Testes

```bash
npm test
npm run check
```

Os testes usam dados fictícios e APIs simuladas, sem precisar de credenciais.

## 📄 Licença

Distribuído sob a licença [MIT](LICENSE).
## 🌍 Versão 0.3 — 7 redes + onboarding de contas

| Rede | Publicar | Comentários | DMs | Autorização |
|---|---|---|---|---|
| Facebook | Reel, vídeo no Feed (`--type feed`), foto (`--type photo`), texto/link (`--type text`) | ✅ worker | ✅ Messenger | System User Token |
| Instagram | Reel, imagem no feed, vídeo, carrossel (via `--media-url` pública) | ✅ worker | ✅ worker | Page Token da Página vinculada (`instagram.ig_user_id`) |
| YouTube | Short | ✅ worker | — | `auth-channel <avatar>` |
| TikTok | vídeo (upload em chunks ou `PULL_FROM_URL`) | ❌ API oficial pública não expõe | ❌ | `auth-tiktok <avatar>` |
| LinkedIn | texto, imagem, vídeo | ✅ worker (posts publicados pelo motor ou `linkedin.post_urns`) | ❌ API restrita | `auth-linkedin <avatar>` |
| X | texto, imagem, vídeo | ✅ menções/respostas | ✅ worker | `auth-x <avatar>` (OAuth 2.0 PKCE) |
| Threads | texto, imagem, vídeo, carrossel | ✅ respostas | ❌ API não expõe DMs | `auth-threads <avatar>` (token de 60 dias, renovado) |

> ⚠️ **TikTok:** comentários e DMs são restritos na API oficial (só parceiros aprovados). O worker ignora o TikTok.

### Publicar
```bat
node src/cli.js publish --avatar <slug> --video video.mp4 --targets facebook,youtube
node src/cli.js publish --avatar <slug> --video video.mp4 --targets facebook --type feed
node src/cli.js publish --avatar <slug> --targets facebook --type text --text "Olá" --link https://exemplo.com
node src/cli.js publish --avatar <slug> --targets instagram --type reel --media-url https://cdn.exemplo.com/video.mp4
node src/cli.js publish --avatar <slug> --targets instagram,threads --type carousel --media-urls https://cdn.exemplo.com/1.jpg,https://cdn.exemplo.com/2.jpg --description "Legenda"
node src/cli.js publish --avatar <slug> --video video.mp4 --targets tiktok,linkedin,x --dry-run
node src/cli.js networks-status
```
Sem `--targets`, continua publicando só em Facebook (Reel) + YouTube, como antes. Instagram e Threads exigem URL pública da mídia (`--media-url`).

### Autorizar redes novas
Cada comando abre o navegador e salva o token em `tokens/<avatar>.<rede>.json` (nunca versionar):
```bat
node src/cli.js auth-tiktok <avatar>
node src/cli.js auth-linkedin <avatar>
node src/cli.js auth-x <avatar>
node src/cli.js auth-threads <avatar>
```
As credenciais dos apps ficam no `.env.local` (veja `.env.local.example`). Cadastre nos apps a redirect URI `http://127.0.0.1:<porta>/callback` (ou fixe com `*_REDIRECT_URI` + `--port`).

### Worker
`node src/cli.js worker --once` também varre Instagram (comentários + DMs), LinkedIn (comentários), X (menções + DMs) e Threads (respostas), **somente** quando o avatar tem o ID/token daquela rede. Redes não configuradas são ignoradas em silêncio (0 erros).
`reply-comment --platform instagram|threads|x|linkedin` e `send-dm --platform instagram|x` respondem manualmente.

### Onboarding de novos avatares
`perfil.json`:
```json
{
  "slug": "novo-avatar",
  "name": "Novo Avatar",
  "handle": "novo.avatar",
  "bio": "...",
  "language": "pt-BR",
  "market": "BR",
  "niche": "...",
  "email": "novo@example.com",
  "avatar_image": "./novo.png",
  "networks": ["facebook", "instagram", "youtube", "tiktok", "linkedin", "x", "threads"],
  "auto_reply": { "enabled": false, "comment_rules": [], "dm_rules": [], "fallback": "escalate_to_bot" }
}
```
```bat
node src/cli.js onboard --input perfil.json
node src/cli.js onboard --status novo-avatar
node src/cli.js onboard --set-step novo-avatar tiktok needs_human_input --reason "código SMS"
node src/cli.js onboard --resume novo-avatar
node src/cli.js onboard --set-step novo-avatar facebook connected --id <page_id>
```
O avatar é criado/atualizado em `accounts.json` sem apagar os existentes (backup em `accounts.json.bak-onboard`). O plano fica em `state/onboarding/<slug>.json`, com checklist por rede, comando OAuth pronto e status `pending` / `needs_human_input` / `connected`. Campos com cara de senha/token no JSON de entrada são descartados.
HTTP: `POST /onboard` (perfil, ou `{ "action": "status" | "resume" | "set-step", "slug": "..." }`), `GET /onboard`, `GET /onboard/<slug>`.

> Criar contas nas plataformas continua exigindo uma pessoa quando aparece captcha, código SMS/2FA ou confirmação de e-mail: o orquestrador organiza o checklist, pausa em `needs_human_input` e retoma depois.
