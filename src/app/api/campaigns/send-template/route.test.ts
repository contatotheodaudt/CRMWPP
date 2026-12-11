import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// ---------------------------------------------------------------------------
// Testes do endpoint do coordenador de marketing.
//
// O banco é um Supabase falso em memória (tabelas = arrays) e a Meta é
// simulada trocando o `fetch` global, então o caminho inteiro roda de
// verdade: regras de consentimento, reserva do limite diário, o núcleo
// de envio compartilhado e a gravação da mensagem. Nenhuma chamada sai
// para a rede e todos os telefones são fictícios.
// ---------------------------------------------------------------------------

type Row = Record<string, unknown>

const h = vi.hoisted(() => {
  const tables: Record<string, Record<string, unknown>[]> = {}
  let seq = 0

  function from(table: string) {
    const filters: ((row: Record<string, unknown>) => boolean)[] = []
    let op: 'select' | 'insert' | 'update' = 'select'
    let payload: Record<string, unknown> = {}
    let orderKey: string | null = null
    let ascending = true
    let limitN: number | null = null

    const rowsOf = () => (tables[table] ??= [])

    // `conversations` é lida com `contact:contacts(*)`.
    const decorate = (row: Record<string, unknown>) =>
      table === 'conversations'
        ? {
            ...row,
            contact:
              (tables.contacts ?? []).find((c) => c.id === row.contact_id) ??
              null,
          }
        : row

    const run = (): { data: Record<string, unknown>[]; error: null } => {
      if (op === 'insert') {
        seq += 1
        const row = {
          id: `${table}-${seq}`,
          // Um milissegundo por linha, para a ordenação por data ser estável.
          created_at: new Date(1_700_000_000_000 + seq).toISOString(),
          ...payload,
        }
        rowsOf().push(row)
        return { data: [row], error: null }
      }
      let matched = rowsOf().filter((r) => filters.every((f) => f(r)))
      if (op === 'update') {
        matched.forEach((r) => Object.assign(r, payload))
        return { data: matched, error: null }
      }
      if (orderKey) {
        const key = orderKey
        matched = [...matched].sort((a, b) => {
          const cmp = String(a[key]).localeCompare(String(b[key]))
          return ascending ? cmp : -cmp
        })
      }
      if (limitN !== null) matched = matched.slice(0, limitN)
      return { data: matched.map(decorate), error: null }
    }

    const one = () => {
      const { data } = run()
      return Promise.resolve({ data: data[0] ?? null, error: null })
    }

    const b = {
      select: () => b,
      insert: (row: Record<string, unknown>) => {
        op = 'insert'
        payload = row
        return b
      },
      update: (patch: Record<string, unknown>) => {
        op = 'update'
        payload = patch
        return b
      },
      eq: (col: string, value: unknown) => {
        filters.push((r) => r[col] === value)
        return b
      },
      like: (col: string, pattern: string) => {
        const suffix = pattern.replace(/^%/, '')
        filters.push((r) => String(r[col] ?? '').endsWith(suffix))
        return b
      },
      order: (col: string, opts?: { ascending?: boolean }) => {
        orderKey = col
        ascending = opts?.ascending ?? true
        return b
      },
      limit: (n: number) => {
        limitN = n
        return b
      },
      single: one,
      maybeSingle: one,
      then: (resolve: (v: unknown) => unknown) => resolve(run()),
    }
    return b
  }

  // Espelha `claim_campaign_send` (migração 040): mesma ação e mesmo
  // contato não repetem; o limite conta os envios `pending` e `sent`.
  function rpc(name: string, args: Record<string, unknown>) {
    if (name !== 'claim_campaign_send') {
      return Promise.resolve({ data: null, error: { message: `rpc ${name}` } })
    }
    const sends = (tables.campaign_sends ??= [])
    const live = sends.filter(
      (s) =>
        s.account_id === args.p_account_id &&
        s.campaign_id === args.p_campaign_id &&
        (s.status === 'pending' || s.status === 'sent')
    )
    const dup = live.find(
      (s) =>
        s.action_id === args.p_action_id && s.contact_id === args.p_contact_id
    )
    if (dup) {
      return Promise.resolve({
        data: {
          outcome: 'duplicate',
          id: dup.id,
          status: dup.status,
          whatsapp_message_id: dup.whatsapp_message_id ?? null,
        },
        error: null,
      })
    }
    if (live.length >= (args.p_daily_cap as number)) {
      return Promise.resolve({
        data: { outcome: 'cap', count: live.length },
        error: null,
      })
    }
    seq += 1
    const row = {
      id: `campaign_sends-${seq}`,
      account_id: args.p_account_id,
      campaign_id: args.p_campaign_id,
      action_id: args.p_action_id,
      contact_id: args.p_contact_id,
      phone: args.p_phone,
      template_name: args.p_template_name,
      template_language: args.p_template_language,
      template_category: args.p_template_category,
      status: 'pending',
    }
    sends.push(row)
    return Promise.resolve({
      data: { outcome: 'claimed', id: row.id, count: live.length + 1 },
      error: null,
    })
  }

  return {
    tables,
    db: { from, rpc },
    reset() {
      for (const key of Object.keys(tables)) delete tables[key]
      seq = 0
    },
  }
})

vi.mock('@/lib/automations/admin-client', () => ({
  supabaseAdmin: () => h.db,
}))
vi.mock('@/lib/flows/admin-client', () => ({
  supabaseAdmin: () => h.db,
}))
vi.mock('@/lib/whatsapp/encryption', () => ({
  decrypt: () => 'token-de-teste',
  encrypt: (v: string) => v,
  isLegacyFormat: () => false,
}))

import { POST } from './route'

const SECRET = 'segredo-de-teste'
const ACCOUNT = 'acc-1'
// Número fictício (faixa 5555 não é atribuída a ninguém).
const PHONE = '+5511955550100'
const PHONE_DIGITS = '5511955550100'

const UTILITY = {
  account_id: ACCOUNT,
  user_id: 'user-1',
  name: 'compra_aprovada',
  category: 'Utility',
  language: 'pt_BR',
  status: 'APPROVED',
  body_text: 'Olá, {{1}}! Sua compra de {{2}} foi aprovada. Acesse: {{3}}',
}
const MARKETING = {
  account_id: ACCOUNT,
  user_id: 'user-1',
  name: 'novidade_do_mes',
  category: 'Marketing',
  language: 'pt_BR',
  status: 'APPROVED',
  body_text: 'Oi, {{1}}! Temos uma novidade para você.',
}

/** Nota de qualidade que a Meta simulada devolve para o número. */
let qualityRating = 'GREEN'
let wamidSeq = 0
const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
  const url = String(input)
  if (init?.method === 'POST' && url.endsWith('/messages')) {
    wamidSeq += 1
    return new Response(
      JSON.stringify({ messages: [{ id: `wamid.TESTE${wamidSeq}` }] }),
      { status: 200 }
    )
  }
  return new Response(
    JSON.stringify({
      id: 'PNID-1',
      display_phone_number: '+55 11 95555-0199',
      quality_rating: qualityRating,
    }),
    { status: 200 }
  )
})

/** Só as chamadas de envio (POST /messages) feitas à Meta simulada. */
function metaSends() {
  return fetchMock.mock.calls
    .filter(([url, init]) => init?.method === 'POST' && String(url).endsWith('/messages'))
    .map(([url, init]) => ({
      url: String(url),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    }))
}

function seed(table: string, row: Row): Row {
  const withDefaults = {
    id: `${table}-seed-${(h.tables[table]?.length ?? 0) + 1}`,
    created_at: new Date(1_600_000_000_000).toISOString(),
    ...row,
  }
  ;(h.tables[table] ??= []).push(withDefaults)
  return withDefaults
}

function seedContact(): Row {
  return seed('contacts', {
    id: 'contact-1',
    account_id: ACCOUNT,
    phone: PHONE_DIGITS,
    name: 'Contato de Teste',
  })
}

function seedConsent(kind: string, status: string, at: number) {
  seed('contact_consent_events', {
    account_id: ACCOUNT,
    contact_id: 'contact-1',
    kind,
    status,
    source: status === 'opt_out' ? 'whatsapp_inbound' : 'formulario',
    created_at: new Date(at).toISOString(),
  })
}

function request(
  body: Record<string, unknown>,
  headers: Record<string, string> = { 'x-campaign-secret': SECRET }
) {
  return new Request('http://localhost/api/campaigns/send-template', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

function utilityBody(overrides: Record<string, unknown> = {}) {
  return {
    template: 'compra_aprovada',
    language: 'pt_BR',
    to: PHONE,
    params: ['Ana', 'Curso de Teste', 'https://example.com/acesso'],
    campaign_id: 'camp-1',
    action_id: 'acao-1',
    ...overrides,
  }
}

function marketingBody(overrides: Record<string, unknown> = {}) {
  return {
    template: 'novidade_do_mes',
    language: 'pt_BR',
    to: PHONE,
    params: ['Ana'],
    campaign_id: 'camp-mkt',
    action_id: 'acao-1',
    ...overrides,
  }
}

beforeEach(() => {
  h.reset()
  qualityRating = 'GREEN'
  wamidSeq = 0
  process.env.CAMPAIGN_API_SECRET = SECRET
  delete process.env.CAMPAIGN_DAILY_CAP
  delete process.env.CAMPAIGN_ACCOUNT_ID
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})

  seed('whatsapp_config', {
    account_id: ACCOUNT,
    user_id: 'user-1',
    phone_number_id: 'PNID-1',
    access_token: 'token-cifrado',
  })
  seed('message_templates', UTILITY)
  seed('message_templates', MARKETING)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('POST /api/campaigns/send-template — segredo', () => {
  it('responde 401 sem o header x-campaign-secret', async () => {
    const res = await POST(request(utilityBody(), {}))

    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: 'nao_autorizado' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(h.tables.campaign_sends ?? []).toHaveLength(0)
  })

  it('responde 401 com o segredo errado', async () => {
    const res = await POST(
      request(utilityBody(), { 'x-campaign-secret': 'outro-segredo' })
    )

    expect(res.status).toBe(401)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('recusa tudo quando CAMPAIGN_API_SECRET não está definido', async () => {
    delete process.env.CAMPAIGN_API_SECRET

    const res = await POST(request(utilityBody(), { 'x-campaign-secret': '' }))

    expect(res.status).toBe(503)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('POST /api/campaigns/send-template — consentimento', () => {
  it('recusa marketing para contato sem opt-in e não cria contato', async () => {
    const res = await POST(request(marketingBody()))

    expect(res.status).toBe(403)
    expect((await res.json()).error).toBe('sem_opt_in')
    expect(metaSends()).toHaveLength(0)
    // Nada de contato ou conversa órfãos por causa de um envio barrado.
    expect(h.tables.contacts ?? []).toHaveLength(0)
    expect(h.tables.conversations ?? []).toHaveLength(0)
    // A tentativa fica registrada, com campanha e ação.
    expect(h.tables.campaign_sends).toHaveLength(1)
    expect(h.tables.campaign_sends[0]).toMatchObject({
      campaign_id: 'camp-mkt',
      action_id: 'acao-1',
      status: 'blocked',
      block_reason: 'sem_opt_in',
    })
  })

  it('recusa utilidade para contato sem nenhum consentimento', async () => {
    const res = await POST(request(utilityBody()))

    expect(res.status).toBe(403)
    expect((await res.json()).error).toBe('sem_opt_in')
    expect(metaSends()).toHaveLength(0)
  })

  it('compra pela Hubla não libera marketing', async () => {
    const res = await POST(
      request(marketingBody({ consent_source: 'checkout_hubla' }))
    )

    expect(res.status).toBe(403)
    expect((await res.json()).error).toBe('sem_opt_in')
    expect(metaSends()).toHaveLength(0)
  })

  it('recusa marketing depois do opt-out, mesmo com consent_source novo', async () => {
    seedContact()
    seedConsent('marketing', 'opt_in', 1_650_000_000_000)
    seedConsent('marketing', 'opt_out', 1_660_000_000_000)

    const res = await POST(
      request(marketingBody({ consent_source: 'formulario' }))
    )

    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({
      error: 'sem_opt_in',
      motivo: expect.stringContaining('opt-out'),
    })
    expect(metaSends()).toHaveLength(0)
    expect(h.tables.campaign_sends[0]).toMatchObject({
      status: 'blocked',
      block_reason: 'opt_out',
      contact_id: 'contact-1',
    })
    // O consent_source da requisição não apagou nem sobrescreveu o opt-out.
    expect(h.tables.contact_consent_events).toHaveLength(2)
  })

  it('opt-out de marketing não bloqueia utilidade de quem comprou', async () => {
    seedContact()
    seedConsent('marketing', 'opt_out', 1_660_000_000_000)

    const res = await POST(
      request(utilityBody({ consent_source: 'checkout_hubla' }))
    )

    expect(res.status).toBe(200)
    expect(metaSends()).toHaveLength(1)
  })
})

describe('POST /api/campaigns/send-template — sucesso', () => {
  it('envia utilidade com consentimento transacional e registra o envio', async () => {
    const res = await POST(
      request(utilityBody({ consent_source: 'checkout_hubla' }))
    )

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ message_id: 'wamid.TESTE1' })

    // A chamada à Meta saiu com o template, o idioma e as variáveis.
    const sends = metaSends()
    expect(sends).toHaveLength(1)
    expect(sends[0].url).toContain('/PNID-1/messages')
    expect(sends[0].body).toMatchObject({
      messaging_product: 'whatsapp',
      to: PHONE_DIGITS,
      type: 'template',
      template: {
        name: 'compra_aprovada',
        language: { code: 'pt_BR' },
        components: [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: 'Ana' },
              { type: 'text', text: 'Curso de Teste' },
              { type: 'text', text: 'https://example.com/acesso' },
            ],
          },
        ],
      },
    })
    // Utilidade não consulta a nota de qualidade.
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Consentimento gravado com origem.
    expect(h.tables.contact_consent_events).toHaveLength(1)
    expect(h.tables.contact_consent_events[0]).toMatchObject({
      kind: 'transactional',
      status: 'opt_in',
      source: 'checkout_hubla',
      campaign_id: 'camp-1',
      action_id: 'acao-1',
    })

    // Envio registrado com campanha, ação e o id da Meta.
    expect(h.tables.campaign_sends).toHaveLength(1)
    expect(h.tables.campaign_sends[0]).toMatchObject({
      campaign_id: 'camp-1',
      action_id: 'acao-1',
      template_name: 'compra_aprovada',
      template_category: 'Utility',
      status: 'sent',
      whatsapp_message_id: 'wamid.TESTE1',
    })

    // A mensagem aparece na conversa, com o texto já preenchido.
    expect(h.tables.messages).toHaveLength(1)
    expect(h.tables.messages[0]).toMatchObject({
      content_type: 'template',
      template_name: 'compra_aprovada',
      content_text:
        'Olá, Ana! Sua compra de Curso de Teste foi aprovada. Acesse: https://example.com/acesso',
    })
  })

  it('envia marketing para contato com opt-in e número com boa qualidade', async () => {
    seedContact()
    seedConsent('marketing', 'opt_in', 1_650_000_000_000)

    const res = await POST(request(marketingBody()))

    expect(res.status).toBe(200)
    expect(metaSends()).toHaveLength(1)
    // O consentimento já existia: nada novo é gravado.
    expect(h.tables.contact_consent_events).toHaveLength(1)
  })

  it('não repete o mesmo action_id para o mesmo contato', async () => {
    const body = utilityBody({ consent_source: 'checkout_hubla' })

    const first = await POST(request(body))
    const second = await POST(request(body))

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(await second.json()).toEqual({
      message_id: 'wamid.TESTE1',
      duplicado: true,
    })
    expect(metaSends()).toHaveLength(1)
  })

  it('marca o envio como falho quando a Meta recusa', async () => {
    fetchMock.mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({ error: { message: 'Template não existe', code: 132001 } }),
          { status: 400 }
        )
    )

    const res = await POST(
      request(utilityBody({ consent_source: 'checkout_hubla' }))
    )

    expect(res.status).toBe(502)
    expect((await res.json()).error).toBe('falha_meta')
    expect(h.tables.campaign_sends[0]).toMatchObject({ status: 'failed' })
    expect(h.tables.messages ?? []).toHaveLength(0)
  })
})

describe('POST /api/campaigns/send-template — limite diário', () => {
  it('recusa quando a campanha atinge CAMPAIGN_DAILY_CAP', async () => {
    process.env.CAMPAIGN_DAILY_CAP = '2'
    const send = (actionId: string) =>
      POST(
        request(
          utilityBody({ action_id: actionId, consent_source: 'checkout_hubla' })
        )
      )

    expect((await send('acao-1')).status).toBe(200)
    expect((await send('acao-2')).status).toBe(200)
    const third = await send('acao-3')

    expect(third.status).toBe(403)
    expect((await third.json()).error).toBe('limite_diario')
    expect(metaSends()).toHaveLength(2)
    expect(
      h.tables.campaign_sends.filter((s) => s.block_reason === 'limite_diario')
    ).toHaveLength(1)
  })

  it('o limite é por campanha: outra campanha continua enviando', async () => {
    process.env.CAMPAIGN_DAILY_CAP = '1'

    const first = await POST(
      request(utilityBody({ consent_source: 'checkout_hubla' }))
    )
    const other = await POST(
      request(utilityBody({ campaign_id: 'camp-2' }))
    )

    expect(first.status).toBe(200)
    expect(other.status).toBe(200)
  })
})

describe('POST /api/campaigns/send-template — nota de qualidade', () => {
  it('recusa marketing quando a nota do número está baixa e diz o motivo', async () => {
    seedContact()
    seedConsent('marketing', 'opt_in', 1_650_000_000_000)
    qualityRating = 'RED'

    const res = await POST(request(marketingBody()))

    expect(res.status).toBe(403)
    expect(await res.json()).toMatchObject({
      error: 'qualidade_baixa',
      motivo: expect.stringContaining('RED'),
    })
    expect(metaSends()).toHaveLength(0)
    expect(h.tables.campaign_sends[0]).toMatchObject({
      status: 'blocked',
      block_reason: 'qualidade_baixa',
    })
  })
})

describe('POST /api/campaigns/send-template — validação', () => {
  it('responde 400 quando faltam variáveis do template', async () => {
    const res = await POST(
      request(utilityBody({ params: ['Ana'], consent_source: 'checkout_hubla' }))
    )

    expect(res.status).toBe(400)
    expect((await res.json()).error).toBe('requisicao_invalida')
    expect(metaSends()).toHaveLength(0)
  })

  it('responde 400 para consent_source desconhecido', async () => {
    const res = await POST(request(utilityBody({ consent_source: 'comprei_lista' })))

    expect(res.status).toBe(400)
  })

  it('responde 404 para template que não está cadastrado', async () => {
    const res = await POST(request(utilityBody({ template: 'nao_existe' })))

    expect(res.status).toBe(404)
    expect((await res.json()).error).toBe('template_nao_encontrado')
  })

  it('responde 409 para template ainda não aprovado pela Meta', async () => {
    h.tables.message_templates[0].status = 'PENDING'

    const res = await POST(
      request(utilityBody({ consent_source: 'checkout_hubla' }))
    )

    expect(res.status).toBe(409)
    expect((await res.json()).error).toBe('template_nao_aprovado')
    expect(metaSends()).toHaveLength(0)
  })
})
