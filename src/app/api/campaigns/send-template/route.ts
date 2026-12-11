// ============================================================
// POST /api/campaigns/send-template — envio de template para o bot
// coordenador de marketing.
//
// Autenticação: header `x-campaign-secret`, comparado em tempo
// constante com `CAMPAIGN_API_SECRET`. É um segredo de servidor para
// servidor, separado das chaves da API pública (`/api/v1`), porque
// este endpoint aplica regras que a API pública não aplica:
// consentimento, limite diário por campanha e nota de qualidade.
//
// Corpo:
//   {
//     "template": "compra_aprovada",     // nome do template aprovado
//     "language": "pt_BR",               // opcional, padrão pt_BR
//     "to": "+5511999990000",            // E.164
//     "params": ["Ana", "Curso X", "https://…"],  // variáveis do corpo
//     "campaign_id": "…",                // obrigatório
//     "action_id": "…",                  // obrigatório
//     "consent_source": "checkout_hubla" // opcional
//   }
//
// Respostas:
//   200 { "message_id": "wamid…" }
//   401 { "error": "nao_autorizado" }
//   403 { "error": "sem_opt_in" | "limite_diario" | "qualidade_baixa", "motivo": "…" }
//   400 / 404 / 409 / 502 / 503 com { "error": "…", "motivo": "…" }
//
// O envio em si reaproveita o mesmo núcleo do inbox e da API pública
// (`resolveConversationByPhone` + `sendMessageToConversation`), então a
// mensagem aparece na conversa do contato como qualquer outra.
// ============================================================

import { createHash, timingSafeEqual } from 'node:crypto'
import { NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'

import { supabaseAdmin } from '@/lib/automations/admin-client'
import {
  applyAssertedSource,
  canSendCategory,
  consentKindForSource,
  isConsentSource,
  loadConsentState,
  recordConsentEvent,
  CONSENT_SOURCES,
  NO_CONSENT,
  type ConsentSource,
  type TemplateCategory,
} from '@/lib/campaigns/consent'
import { findExistingContact } from '@/lib/contacts/dedupe'
import { decrypt } from '@/lib/whatsapp/encryption'
import { verifyPhoneNumber } from '@/lib/whatsapp/meta-api'
import { isValidE164, sanitizePhoneForMeta } from '@/lib/whatsapp/phone-utils'
import { resolveConversationByPhone } from '@/lib/whatsapp/resolve-conversation'
import {
  sendMessageToConversation,
  SendMessageError,
} from '@/lib/whatsapp/send-message'
import { resolveTemplateRow } from '@/lib/whatsapp/template-body'
import {
  extractVariableIndices,
  TEMPLATE_LIMITS,
} from '@/lib/whatsapp/template-validators'

const DEFAULT_LANGUAGE = 'pt_BR'
const DEFAULT_DAILY_CAP = 100
const MAX_ID_LENGTH = 200

function reply(status: number, error: string, motivo?: string) {
  return NextResponse.json(motivo ? { error, motivo } : { error }, { status })
}

/**
 * Compara o segredo em tempo constante. Os dois lados passam por
 * SHA-256 antes, para que nem o tamanho do segredo vaze pelo tempo de
 * resposta (`timingSafeEqual` exige buffers do mesmo tamanho).
 */
function secretMatches(supplied: string, expected: string): boolean {
  const a = createHash('sha256').update(supplied).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

function dailyCap(): number {
  const raw = Number.parseInt(process.env.CAMPAIGN_DAILY_CAP ?? '', 10)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_DAILY_CAP
}

interface ParsedBody {
  template: string
  language: string
  to: string
  params: string[]
  campaignId: string
  actionId: string
  consentSource: ConsentSource | null
}

/** Valida o corpo. Devolve o corpo pronto ou a mensagem do erro. */
function parseBody(raw: unknown): ParsedBody | string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return 'O corpo precisa ser um objeto JSON.'
  }
  const body = raw as Record<string, unknown>

  const template = typeof body.template === 'string' ? body.template.trim() : ''
  if (!TEMPLATE_LIMITS.nameRegex.test(template)) {
    return "'template' é obrigatório (letras minúsculas, números e _)."
  }

  let language = DEFAULT_LANGUAGE
  if (body.language !== undefined) {
    if (typeof body.language !== 'string' || !body.language.trim()) {
      return "'language' precisa ser um texto, por exemplo pt_BR."
    }
    language = body.language.trim()
  }

  const to = typeof body.to === 'string' ? body.to.trim() : ''
  if (!isValidE164(sanitizePhoneForMeta(to))) {
    return "'to' precisa ser um telefone no formato E.164, por exemplo +5511999990000."
  }

  const params: string[] = []
  if (body.params !== undefined) {
    if (!Array.isArray(body.params)) return "'params' precisa ser uma lista."
    for (const p of body.params) {
      if (typeof p !== 'string' && typeof p !== 'number') {
        return "Cada item de 'params' precisa ser um texto."
      }
      const text = String(p)
      // Regra da Meta para variáveis de template: sem quebra de linha,
      // sem tab e sem 4 espaços seguidos. Barrar aqui dá um erro claro
      // em vez de uma recusa genérica da Meta.
      if (!text.trim() || /[\n\r\t]/.test(text) || / {4,}/.test(text)) {
        return "Itens de 'params' não podem ser vazios nem ter quebra de linha, tab ou 4 espaços seguidos."
      }
      params.push(text)
    }
  }

  const campaignId =
    typeof body.campaign_id === 'string' ? body.campaign_id.trim() : ''
  const actionId = typeof body.action_id === 'string' ? body.action_id.trim() : ''
  if (!campaignId || campaignId.length > MAX_ID_LENGTH) {
    return "'campaign_id' é obrigatório."
  }
  if (!actionId || actionId.length > MAX_ID_LENGTH) {
    return "'action_id' é obrigatório."
  }

  let consentSource: ConsentSource | null = null
  if (body.consent_source !== undefined && body.consent_source !== null) {
    if (!isConsentSource(body.consent_source)) {
      return `'consent_source' precisa ser um de: ${CONSENT_SOURCES.join(', ')}.`
    }
    consentSource = body.consent_source
  }

  return { template, language, to, params, campaignId, actionId, consentSource }
}

interface WhatsAppConfigRow {
  account_id: string
  phone_number_id: string
  access_token: string
}

/**
 * Descobre de qual conta o endpoint envia. O segredo é global, então a
 * conta vem de `CAMPAIGN_ACCOUNT_ID`; sem a variável, vale a única
 * conta com WhatsApp conectado. Com mais de uma conta conectada e sem
 * a variável, o endpoint se recusa a adivinhar.
 */
async function resolveCampaignConfig(
  db: SupabaseClient
): Promise<WhatsAppConfigRow | null> {
  const pinned = process.env.CAMPAIGN_ACCOUNT_ID?.trim()
  let query = db
    .from('whatsapp_config')
    .select('account_id, phone_number_id, access_token')
  if (pinned) query = query.eq('account_id', pinned)
  const { data, error } = await query.limit(2)
  if (error || !data || data.length !== 1) return null
  return data[0] as WhatsAppConfigRow
}

/** Registra uma tentativa barrada pelas regras. Não derruba a resposta. */
async function recordBlocked(
  db: SupabaseClient,
  args: {
    accountId: string
    body: ParsedBody
    contactId: string | null
    category: string
    reason: string
  }
): Promise<void> {
  const { error } = await db.from('campaign_sends').insert({
    account_id: args.accountId,
    campaign_id: args.body.campaignId,
    action_id: args.body.actionId,
    contact_id: args.contactId,
    phone: sanitizePhoneForMeta(args.body.to),
    template_name: args.body.template,
    template_language: args.body.language,
    template_category: args.category,
    status: 'blocked',
    block_reason: args.reason,
  })
  if (error) {
    console.error('[campaigns] falha ao registrar bloqueio:', error.message)
  }
}

async function finishSend(
  db: SupabaseClient,
  sendId: string,
  patch: Record<string, unknown>
): Promise<void> {
  const { error } = await db
    .from('campaign_sends')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('id', sendId)
  if (error) {
    console.error('[campaigns] falha ao atualizar envio:', error.message)
  }
}

export async function POST(request: Request) {
  // ---- 1. segredo ------------------------------------------------
  const expected = process.env.CAMPAIGN_API_SECRET
  if (!expected) {
    return reply(503, 'nao_configurado', 'CAMPAIGN_API_SECRET não foi definido.')
  }
  const supplied = request.headers.get('x-campaign-secret') ?? ''
  if (!supplied || !secretMatches(supplied, expected)) {
    return reply(401, 'nao_autorizado')
  }

  // ---- 2. corpo --------------------------------------------------
  const parsed = parseBody(await request.json().catch(() => null))
  if (typeof parsed === 'string') {
    return reply(400, 'requisicao_invalida', parsed)
  }
  const body = parsed

  const db = supabaseAdmin()

  // ---- 3. conta e template ---------------------------------------
  const config = await resolveCampaignConfig(db)
  if (!config) {
    return reply(
      503,
      'nao_configurado',
      'Nenhuma conta do WhatsApp conectada, ou há mais de uma e CAMPAIGN_ACCOUNT_ID não foi definido.'
    )
  }
  const accountId = config.account_id

  const resolved = await resolveTemplateRow(
    db,
    accountId,
    body.template,
    body.language
  )
  const template = resolved.row
  if (!template) {
    return reply(
      404,
      'template_nao_encontrado',
      `O template "${body.template}" (${body.language}) não está cadastrado nesta conta. Cadastre ou sincronize em Configurações → Templates.`
    )
  }
  if (template.status && template.status !== 'APPROVED') {
    return reply(
      409,
      'template_nao_aprovado',
      `O template "${body.template}" está com status ${template.status} na Meta.`
    )
  }
  if (template.category !== 'Marketing' && template.category !== 'Utility') {
    return reply(
      400,
      'categoria_nao_suportada',
      'Este endpoint envia só templates de marketing e de utilidade.'
    )
  }
  const category: TemplateCategory = template.category

  const expectedParams = extractVariableIndices(template.body_text).length
  if (body.params.length !== expectedParams) {
    return reply(
      400,
      'requisicao_invalida',
      `O template "${body.template}" espera ${expectedParams} parâmetro(s) e vieram ${body.params.length}.`
    )
  }

  // ---- 4. consentimento ------------------------------------------
  // Só procura o contato; ainda não cria nada. Um envio barrado não
  // deve deixar um contato e uma conversa vazios para trás.
  const existingContact = await findExistingContact(db, accountId, body.to)
  let stored = NO_CONSENT
  if (existingContact) {
    try {
      stored = await loadConsentState(db, accountId, existingContact.id)
    } catch (err) {
      // Sem conseguir ler o consentimento, não envia.
      console.error(
        '[campaigns] falha ao ler consentimento:',
        err instanceof Error ? err.message : err
      )
      return reply(500, 'erro_interno', 'Não foi possível ler o consentimento.')
    }
  }
  const consent = applyAssertedSource(stored, body.consentSource)

  if (!canSendCategory(consent.state, category)) {
    const optedOut = consent.state.marketing === 'opt_out'
    await recordBlocked(db, {
      accountId,
      body,
      contactId: existingContact?.id ?? null,
      category,
      reason: optedOut ? 'opt_out' : 'sem_opt_in',
    })
    return reply(
      403,
      'sem_opt_in',
      category === 'Marketing'
        ? optedOut
          ? 'O contato pediu para não receber marketing (opt-out).'
          : 'O contato não tem opt-in de marketing.'
        : 'O contato não tem consentimento transacional nem opt-in.'
    )
  }

  // ---- 5. nota de qualidade (só marketing) ------------------------
  if (category === 'Marketing') {
    let lowQuality: string | null = null
    if (template.quality_score === 'RED') {
      lowQuality = 'A Meta marcou este template com qualidade baixa (RED).'
    } else {
      try {
        const info = await verifyPhoneNumber({
          phoneNumberId: config.phone_number_id,
          accessToken: decrypt(config.access_token),
        })
        if (info.quality_rating?.toUpperCase() === 'RED') {
          lowQuality =
            'A nota de qualidade do número na Meta está baixa (RED). Marketing fica pausado até ela subir.'
        }
      } catch (err) {
        // Sem resposta da Meta não dá para saber a nota. O envio segue:
        // se a Meta estiver fora do ar, ele vai falhar logo adiante de
        // qualquer jeito, e o erro registrado será o do envio.
        console.warn(
          '[campaigns] não foi possível ler a nota de qualidade:',
          err instanceof Error ? err.message : err
        )
      }
    }
    if (lowQuality) {
      await recordBlocked(db, {
        accountId,
        body,
        contactId: existingContact?.id ?? null,
        category,
        reason: 'qualidade_baixa',
      })
      return reply(403, 'qualidade_baixa', lowQuality)
    }
  }

  // ---- 6. contato, conversa e registro do consentimento -----------
  let sendId: string | null = null
  try {
    const conversation = await resolveConversationByPhone(db, accountId, body.to)

    if (consent.shouldRecord && body.consentSource) {
      await recordConsentEvent(db, {
        accountId,
        contactId: conversation.contactId,
        kind: consentKindForSource(body.consentSource),
        status: 'opt_in',
        source: body.consentSource,
        campaignId: body.campaignId,
        actionId: body.actionId,
      })
    }

    // ---- 7. limite diário, contado no banco -----------------------
    const { data: claim, error: claimError } = await db.rpc(
      'claim_campaign_send',
      {
        p_account_id: accountId,
        p_campaign_id: body.campaignId,
        p_action_id: body.actionId,
        p_contact_id: conversation.contactId,
        p_phone: sanitizePhoneForMeta(body.to),
        p_template_name: body.template,
        p_template_language: resolved.language,
        p_template_category: category,
        p_daily_cap: dailyCap(),
      }
    )
    if (claimError || !claim) {
      console.error('[campaigns] falha ao reservar envio:', claimError?.message)
      return reply(500, 'erro_interno', 'Não foi possível registrar o envio.')
    }

    const outcome = claim as {
      outcome: 'claimed' | 'duplicate' | 'cap'
      id?: string
      status?: string
      whatsapp_message_id?: string | null
    }

    if (outcome.outcome === 'cap') {
      await recordBlocked(db, {
        accountId,
        body,
        contactId: conversation.contactId,
        category,
        reason: 'limite_diario',
      })
      return reply(
        403,
        'limite_diario',
        `A campanha já atingiu o limite de ${dailyCap()} envios hoje.`
      )
    }

    if (outcome.outcome === 'duplicate') {
      // Mesma ação, mesmo contato: não manda de novo. Se o primeiro
      // envio já saiu, devolve o mesmo message_id, para que repetir a
      // chamada depois de um timeout seja seguro.
      if (outcome.status === 'sent' && outcome.whatsapp_message_id) {
        return NextResponse.json({
          message_id: outcome.whatsapp_message_id,
          duplicado: true,
        })
      }
      return reply(
        409,
        'envio_em_andamento',
        'Este action_id já está sendo enviado para este contato.'
      )
    }

    sendId = outcome.id ?? null

    // ---- 8. envio pela Meta ---------------------------------------
    const result = await sendMessageToConversation(db, accountId, {
      conversationId: conversation.conversationId,
      messageType: 'template',
      templateName: body.template,
      templateLanguage: resolved.language,
      templateParams: body.params,
    })

    if (sendId) {
      await finishSend(db, sendId, {
        status: 'sent',
        whatsapp_message_id: result.whatsappMessageId,
        message_id: result.messageId,
      })
    }

    return NextResponse.json({ message_id: result.whatsappMessageId })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Erro desconhecido'
    if (sendId) {
      await finishSend(db, sendId, { status: 'failed', error: message })
    }
    if (err instanceof SendMessageError) {
      return reply(
        err.status,
        err.code === 'meta_error' ? 'falha_meta' : 'falha_envio',
        message
      )
    }
    console.error('[campaigns] erro inesperado:', message)
    return reply(500, 'erro_interno', 'Erro inesperado ao enviar.')
  }
}
