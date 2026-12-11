# Templates de utilidade (pt-BR)

Três templates prontos para cadastrar em **Settings → Message
templates → New Template**. Nenhum foi enviado à Meta.

Para todos eles:

- **Category**: Utility
- **Language**: `pt_BR`
- **Header**: None
- **Footer** e **Buttons**: vazios

Os textos não têm oferta, desconto, cupom nem convite para comprar. Com
qualquer um desses elementos a Meta reclassifica o template como
Marketing. Não acrescente frases como "aproveite" ou "garanta sua
vaga".

A Meta não aceita variável no começo nem no fim do corpo. Por isso todo
corpo abaixo começa e termina com texto fixo.

Os valores de exemplo servem só para a revisão da Meta. São fictícios.

## compra_aprovada

**Template Name**: `compra_aprovada`

**Body Text**:

```
Olá, {{1}}! Sua compra de {{2}} foi aprovada.

Para acessar, use este link: {{3}}

Guarde esta mensagem para entrar de novo quando precisar.
```

| Variável | Conteúdo | Sample value |
| --- | --- | --- |
| `{{1}}` | Nome | `Ana` |
| `{{2}}` | Produto | `Curso de Exemplo` |
| `{{3}}` | Link de acesso | `https://exemplo.com/acesso` |

Chamada do coordenador:

```json
{
  "template": "compra_aprovada",
  "language": "pt_BR",
  "to": "+5511999990000",
  "params": ["Ana", "Curso de Exemplo", "https://exemplo.com/acesso"],
  "campaign_id": "pos-compra",
  "action_id": "acao-1",
  "consent_source": "checkout_hubla"
}
```

## lembrete_evento

**Template Name**: `lembrete_evento`

**Body Text**:

```
Olá, {{1}}! Este é um lembrete da sua inscrição em {{2}}.

Data e hora: {{3}}
Link para entrar: {{4}}

Recomendamos entrar alguns minutos antes do início.
```

| Variável | Conteúdo | Sample value |
| --- | --- | --- |
| `{{1}}` | Nome | `Ana` |
| `{{2}}` | Evento | `Aula ao vivo de exemplo` |
| `{{3}}` | Data e hora | `12/12 às 20h (horário de Brasília)` |
| `{{4}}` | Link | `https://exemplo.com/ao-vivo` |

## gravacao_disponivel

**Template Name**: `gravacao_disponivel`

**Body Text**:

```
Olá, {{1}}! A gravação de {{2}} já está disponível.

Para assistir, use este link: {{3}}

Você recebeu esta mensagem porque se inscreveu neste evento.
```

| Variável | Conteúdo | Sample value |
| --- | --- | --- |
| `{{1}}` | Nome | `Ana` |
| `{{2}}` | Evento | `Aula ao vivo de exemplo` |
| `{{3}}` | Link | `https://exemplo.com/gravacao` |

## Cuidados ao preencher as variáveis

- Cada variável vai em uma linha só. A Meta recusa quebra de linha, tab
  e quatro espaços seguidos dentro de uma variável. O endpoint responde
  400 nesses casos, antes de chamar a Meta.
- O número de itens em `params` precisa ser igual ao número de
  variáveis do template.
- No nome do produto ou do evento, não escreva preço, desconto nem
  chamada de venda. O conteúdo das variáveis também conta para a
  classificação da mensagem.
- `gravacao_disponivel` é o que mais corre risco de reclassificação. Se
  a Meta aprovar como Marketing, ele só poderá ir para quem tem opt-in
  de marketing.
