# WhatsApp oficial para campanhas (Nova Mente)

Este guia explica como conectar a conta da Meta da Nova Mente ao CRM e
como o bot coordenador de marketing envia templates por ele.

O CRM passa a ser o único canal de WhatsApp em massa. O WhatsApp não
oficial continua só no atendimento 1:1, em outro sistema.

Os rótulos de tela aparecem em inglês porque é assim que o painel os
mostra hoje.

## O que já vem pronto no CRM

Nada disto precisou ser construído para a fase 1:

- **Conexão da conta da Meta**: Settings → WhatsApp connection guarda o
  Phone Number ID, o WhatsApp Business Account ID, o token (cifrado no
  banco) e o token de verificação do webhook.
- **Webhook**: `/api/whatsapp/webhook` recebe mensagens, status de
  entrega e mudanças de status e de qualidade dos templates.
- **Templates**: Settings → Message templates cria, envia para aprovação
  e sincroniza com a Meta.
- **Envio**: o mesmo núcleo usado pelo inbox e pela API pública
  (`/api/v1/messages`).
- **Disparos manuais**: a tela Broadcasts continua existindo.

A fase 1 acrescenta o consentimento por contato, o endpoint do
coordenador com as regras de envio e o registro de cada envio.

## 1. O que criar no Business Manager

Você vai precisar de acesso de administrador ao Business Manager da
Nova Mente.

1. **Verificação da empresa.** Em business.facebook.com → Configurações
   → Central de segurança, conclua a verificação do negócio. Sem ela a
   Meta mantém limites baixos de envio.
2. **Conta do WhatsApp Business (WABA) e número.** Em Contas → Contas
   do WhatsApp, crie a conta e adicione o número oficial. O número não
   pode estar em uso no aplicativo comum do WhatsApp nem no WhatsApp
   Business do celular. Confirme por SMS ou ligação e aguarde a
   aprovação do nome de exibição.
3. **PIN da verificação em duas etapas.** No Gerenciador do WhatsApp →
   Números de telefone → o número → Verificação em duas etapas, defina
   um PIN de 6 dígitos. O CRM usa esse PIN para registrar o número.
4. **Forma de pagamento.** Em Contas do WhatsApp → Configurações de
   pagamento, cadastre o cartão. Mensagens de template são cobradas
   pela Meta.
5. **App.** Em developers.facebook.com → Meus apps → Criar app, escolha
   o tipo Business e adicione o produto WhatsApp. Vincule o app ao
   Business Manager da Nova Mente. Depois mude o app para o modo
   **Live**; em modo de desenvolvimento a Meta só entrega webhooks de
   números de teste.
6. **Usuário do sistema e token permanente.** Em Configurações do
   negócio → Usuários → Usuários do sistema, crie um usuário do sistema
   com papel de administrador. Atribua a ele o app e a conta do
   WhatsApp, com controle total. Gere um token sem data de expiração
   com as permissões `whatsapp_business_messaging` e
   `whatsapp_business_management`.

Ao final você terá cinco valores:

| Valor | Onde encontrar |
| --- | --- |
| Phone Number ID | App → WhatsApp → API Setup |
| WhatsApp Business Account ID | App → WhatsApp → API Setup |
| Token permanente | Usuário do sistema (passo 6) |
| PIN de duas etapas | Definido no passo 3 |
| App Secret | App → Configurações → Básico |

Nenhum desses valores entra no repositório. O token e o PIN vão pela
tela do CRM; o App Secret vai como variável de ambiente.

## 2. Variáveis de ambiente

Defina no servidor onde o CRM roda (nunca em arquivo versionado).

| Variável | Obrigatória | Para que serve |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | sim | URL do projeto Supabase |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | sim | Chave anônima do Supabase |
| `SUPABASE_SERVICE_ROLE_KEY` | sim | Chave de serviço, usada pelo webhook e pelo endpoint de campanhas |
| `ENCRYPTION_KEY` | sim | 64 caracteres hexadecimais; cifra o token da Meta no banco |
| `META_APP_SECRET` | sim | App Secret; valida a assinatura de cada webhook |
| `CAMPAIGN_API_SECRET` | sim, para campanhas | Segredo do endpoint do coordenador |
| `CAMPAIGN_DAILY_CAP` | não | Limite de envios por campanha por dia. Padrão: 100 |
| `CAMPAIGN_ACCOUNT_ID` | não | `accounts.id` da conta que envia. Só é preciso se houver mais de uma conta com WhatsApp conectado |
| `META_APP_ID` | não | Só para templates com imagem no cabeçalho |

Gere os segredos assim:

```bash
openssl rand -hex 32   # CAMPAIGN_API_SECRET
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"   # ENCRYPTION_KEY
```

O mesmo valor de `CAMPAIGN_API_SECRET` precisa estar configurado no
bot coordenador.

## 3. Banco de dados

Aplique a migração `supabase/migrations/040_campaign_consent_and_sends.sql`
no projeto Supabase (SQL Editor ou `supabase db push`). Ela cria:

- `contact_consent_events`: histórico de opt-in e opt-out por contato;
- `campaign_sends`: um registro por tentativa de envio;
- `claim_campaign_send()`: conta o limite diário dentro do banco.

A migração pode ser executada mais de uma vez sem efeito colateral.

## 4. Conectar a conta no CRM

1. Entre no CRM como administrador e abra **Settings → WhatsApp
   connection**.
2. Preencha **Phone Number ID**, **WhatsApp Business Account ID** e
   **Permanent Access Token**.
3. Em **Webhook Verify Token**, invente um texto longo. Guarde-o: ele
   será repetido na Meta no próximo passo.
4. Em **Two-step verification PIN**, informe o PIN do número.
5. Clique em **Save Configuration** e depois em **Test API
   Connection**. O teste mostra o número e o nome verificado.

## 5. Apontar o webhook

1. Na mesma tela, copie o **Webhook Callback URL**. Ele tem o formato
   `https://SEU-DOMINIO/api/whatsapp/webhook`.
2. No app da Meta, abra **WhatsApp → Configuration** e clique em
   **Edit** na seção Webhook.
3. Cole a URL em Callback URL e o mesmo **Webhook Verify Token** do
   passo anterior. Confirme.
4. Assine estes campos:
   - `messages`: mensagens recebidas e status de entrega. É por aqui
     que o opt-out (SAIR, PARAR, CANCELAR) chega;
   - `message_template_status_update`: aprovação e reprovação;
   - `message_template_quality_update`: nota de qualidade do template;
   - `message_template_components_update`: alterações feitas pela Meta.
5. De volta ao CRM, clique em **Verify with Meta**. O status deve ficar
   como registrado.
6. Envie uma mensagem de um celular para o número oficial. Ela precisa
   aparecer no Inbox. Se não aparecer, confira se o app está em modo
   Live e se o `META_APP_SECRET` é o do mesmo app.

## 6. Aprovar os três templates

Os textos estão em [templates-utilidade.md](./templates-utilidade.md).
Para cada um:

1. Abra **Settings → Message templates → New Template**.
2. Copie nome, categoria (**Utility**), idioma (`pt_BR`), corpo e
   valores de exemplo exatamente como estão no documento.
3. Clique em **Submit for Approval**.
4. Aguarde. A aprovação costuma sair em minutos, mas pode levar até um
   dia. O status muda sozinho pelo webhook; **Sync from Meta** força a
   atualização.

Depois da aprovação, confira se a categoria continua **Utility**. A
Meta pode reclassificar um template como Marketing ao revisar o texto.
Se isso acontecer, o endpoint passa a exigir opt-in de marketing para
ele. Corrija o texto e envie de novo, em vez de contornar a regra.

## 7. O endpoint do coordenador

```
POST /api/campaigns/send-template
x-campaign-secret: <CAMPAIGN_API_SECRET>
Content-Type: application/json
```

```json
{
  "template": "compra_aprovada",
  "language": "pt_BR",
  "to": "+5511999990000",
  "params": ["Ana", "Curso de Exemplo", "https://exemplo.com/acesso"],
  "campaign_id": "boas-vindas-2026-12",
  "action_id": "acao-123",
  "consent_source": "checkout_hubla"
}
```

| Campo | Obrigatório | Observação |
| --- | --- | --- |
| `template` | sim | Nome do template já aprovado |
| `language` | não | Padrão `pt_BR` |
| `to` | sim | Telefone em E.164 |
| `params` | conforme o template | Um item por variável do corpo, na ordem |
| `campaign_id` | sim | Identifica a campanha; o limite diário é por campanha |
| `action_id` | sim | Identifica a ação do coordenador |
| `consent_source` | não | `checkout_hubla`, `formulario`, `whatsapp_inbound` ou `importacao` |

### Respostas

| Status | Corpo | Significado |
| --- | --- | --- |
| 200 | `{ "message_id": "wamid…" }` | A Meta aceitou a mensagem |
| 401 | `{ "error": "nao_autorizado" }` | Segredo ausente ou errado |
| 403 | `{ "error": "sem_opt_in" }` | O contato não tem o consentimento exigido, ou pediu para sair |
| 403 | `{ "error": "limite_diario" }` | A campanha atingiu o limite do dia |
| 403 | `{ "error": "qualidade_baixa" }` | A nota de qualidade está baixa; marketing fica pausado |
| 400 | `{ "error": "requisicao_invalida" }` | Corpo inválido ou número de `params` diferente do template |
| 404 | `{ "error": "template_nao_encontrado" }` | Template não cadastrado nesta conta |
| 409 | `{ "error": "template_nao_aprovado" }` | Template ainda não aprovado |
| 409 | `{ "error": "envio_em_andamento" }` | O mesmo `action_id` já está sendo enviado a este contato |
| 502 | `{ "error": "falha_meta" }` | A Meta recusou o envio |
| 503 | `{ "error": "nao_configurado" }` | Falta `CAMPAIGN_API_SECRET` ou a conta do WhatsApp |

Toda resposta de erro, menos a 401, traz também o campo `motivo` com a
explicação em português.

### Regras de consentimento

- **Marketing** só vai para contato com opt-in de marketing e sem
  opt-out posterior.
- **Utilidade** vai para quem tem consentimento transacional ou opt-in
  de marketing.
- `checkout_hubla` vale como consentimento **transacional**: quem
  comprou recebe o acesso e os avisos do que comprou, mas não
  campanhas. As origens `formulario`, `whatsapp_inbound` e `importacao`
  valem como opt-in de **marketing**. Use-as só quando a pessoa
  realmente aceitou receber mensagens.
- O `consent_source` é gravado na primeira vez, com a data, a campanha
  e a ação. Ele **nunca desfaz um opt-out**.
- Quem responde **SAIR**, **PARAR** ou **CANCELAR** (a mensagem inteira,
  sem diferenciar maiúsculas ou acentos) deixa de receber marketing. O
  opt-out fica registrado em `contact_consent_events`. Frases como
  "quero cancelar meu pedido" não contam: são pedidos de atendimento.
- O opt-out vale para marketing. Quem comprou continua recebendo
  mensagens de utilidade.

Para recolocar na lista alguém que pediu para sair e depois aceitou de
novo, insira um evento novo em `contact_consent_events` com `kind =
'marketing'` e `status = 'opt_in'`. Ainda não há tela para isso.

### Limite diário

Cada campanha envia no máximo `CAMPAIGN_DAILY_CAP` mensagens por dia. O
dia vira à meia-noite do horário de Brasília. A contagem é feita no
banco, então chamadas simultâneas não ultrapassam o limite. Envios que
falharam ou foram bloqueados não contam.

### Repetição segura

Repetir uma chamada com o mesmo `campaign_id`, `action_id` e telefone
não envia a mensagem duas vezes. Se a primeira já saiu, a resposta é
200 com o mesmo `message_id` e `"duplicado": true`.

### Nota de qualidade

Antes de enviar marketing, o endpoint consulta a nota de qualidade do
número na Meta. Com nota **RED** ele recusa com `qualidade_baixa`. O
mesmo vale para um template que a Meta marcou como RED. Templates de
utilidade não passam por essa checagem.

Se a consulta da nota falhar por instabilidade da Meta, o envio segue.

### Onde ver o que foi enviado

- No Inbox, cada mensagem aparece na conversa do contato.
- No banco, `campaign_sends` guarda todas as tentativas:

```sql
select created_at, campaign_id, action_id, phone, template_name,
       status, block_reason, error
from campaign_sends
order by created_at desc
limit 50;
```

## 8. Confirmação do opt-out

O CRM registra o opt-out, mas não responde sozinho. Para confirmar ao
contato, crie uma automação em **Automations** com o gatilho de
palavra-chave (SAIR, PARAR, CANCELAR) e uma mensagem como: "Pronto,
você não vai mais receber nossas novidades por aqui."

Em templates de marketing futuros, inclua no rodapé: "Responda SAIR
para não receber mais".

## O que o Théo precisa fornecer

1. Acesso de administrador ao Business Manager da Nova Mente, com a
   empresa verificada.
2. O número de telefone oficial, livre do aplicativo comum do WhatsApp.
3. Phone Number ID, WhatsApp Business Account ID, token permanente do
   usuário do sistema e PIN de duas etapas.
4. O App Secret do app da Meta.
5. Forma de pagamento cadastrada na conta do WhatsApp.
6. O domínio público onde o CRM vai rodar, para o webhook.
7. Um valor para `CAMPAIGN_API_SECRET`, configurado no CRM e no
   coordenador.
