// ============================================================
// Consentimento de contatos para campanhas (migração 040).
//
// `contact_consent_events` é um histórico: cada opt-in e cada opt-out
// vira uma linha nova. O estado atual de um contato é o evento mais
// recente de cada tipo (`marketing` e `transactional`).
//
// Quem usa:
//   - o endpoint `POST /api/campaigns/send-template`, para decidir se
//     um template pode ir para um contato;
//   - o webhook do WhatsApp, para registrar o opt-out de quem responde
//     SAIR, PARAR ou CANCELAR.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

export const CONSENT_SOURCES = [
  'checkout_hubla',
  'formulario',
  'whatsapp_inbound',
  'importacao',
] as const

export type ConsentSource = (typeof CONSENT_SOURCES)[number]
export type ConsentKind = 'marketing' | 'transactional'
export type ConsentStatus = 'opt_in' | 'opt_out'

export function isConsentSource(value: unknown): value is ConsentSource {
  return (
    typeof value === 'string' &&
    (CONSENT_SOURCES as readonly string[]).includes(value)
  )
}

/**
 * Que tipo de consentimento cada origem representa.
 *
 * Comprar pela Hubla cria uma relação de compra: a pessoa espera
 * receber o acesso e os avisos do que comprou (utilidade), mas não
 * aceitou receber campanhas. As outras origens são um aceite explícito
 * de marketing.
 */
export function consentKindForSource(source: ConsentSource): ConsentKind {
  return source === 'checkout_hubla' ? 'transactional' : 'marketing'
}

export const OPT_OUT_KEYWORDS = ['SAIR', 'PARAR', 'CANCELAR'] as const

/**
 * Devolve a palavra de opt-out quando a mensagem inteira é uma delas
 * (ignorando maiúsculas, acentos, espaços e pontuação nas pontas).
 *
 * A mensagem precisa ser só a palavra. "Quero cancelar meu pedido" é
 * um pedido de atendimento, não um opt-out de marketing.
 */
export function detectOptOutKeyword(text: string | null | undefined): string | null {
  if (!text) return null
  const normalized = text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9 ]/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
  return (OPT_OUT_KEYWORDS as readonly string[]).includes(normalized)
    ? normalized
    : null
}

/** Estado atual de consentimento de um contato. */
export interface ConsentState {
  /** Último evento de marketing, ou null se nunca houve. */
  marketing: ConsentStatus | null
  /** Último evento transacional, ou null se nunca houve. */
  transactional: ConsentStatus | null
}

export const NO_CONSENT: ConsentState = { marketing: null, transactional: null }

interface ConsentEventRow {
  kind: ConsentKind
  status: ConsentStatus
  created_at: string
}

/** Lê o estado atual (evento mais recente de cada tipo) de um contato. */
export async function loadConsentState(
  db: SupabaseClient,
  accountId: string,
  contactId: string
): Promise<ConsentState> {
  const { data, error } = await db
    .from('contact_consent_events')
    .select('kind, status, created_at')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .order('created_at', { ascending: false })

  if (error) {
    throw new Error(`Falha ao ler consentimento: ${error.message}`)
  }

  const state: ConsentState = { marketing: null, transactional: null }
  // Ordenado do mais novo para o mais antigo: o primeiro de cada tipo vence.
  for (const row of (data ?? []) as ConsentEventRow[]) {
    if (state[row.kind] === null) state[row.kind] = row.status
  }
  return state
}

/**
 * Soma ao estado gravado o consentimento informado na requisição.
 *
 * A origem informada só vale quando ainda não existe evento daquele
 * tipo. Em especial, ela nunca desfaz um opt-out: se a pessoa
 * respondeu SAIR, mandar `consent_source: "formulario"` de novo não a
 * recoloca na lista.
 */
export function applyAssertedSource(
  state: ConsentState,
  source: ConsentSource | null
): { state: ConsentState; shouldRecord: boolean } {
  if (!source) return { state, shouldRecord: false }
  const kind = consentKindForSource(source)
  if (state[kind] !== null) return { state, shouldRecord: false }
  return { state: { ...state, [kind]: 'opt_in' }, shouldRecord: true }
}

export type TemplateCategory = 'Marketing' | 'Utility'

/**
 * Regra de envio:
 *   - marketing: só com opt-in de marketing vigente (sem opt-out depois);
 *   - utilidade: com consentimento transacional ou com opt-in de marketing.
 *
 * O opt-out de marketing não bloqueia utilidade para quem tem
 * consentimento transacional: quem comprou continua recebendo o acesso
 * e os avisos do que comprou.
 */
export function canSendCategory(
  state: ConsentState,
  category: TemplateCategory
): boolean {
  const marketingOk = state.marketing === 'opt_in'
  if (category === 'Marketing') return marketingOk
  return marketingOk || state.transactional === 'opt_in'
}

export interface RecordConsentArgs {
  accountId: string
  contactId: string
  kind: ConsentKind
  status: ConsentStatus
  source: ConsentSource
  keyword?: string | null
  campaignId?: string | null
  actionId?: string | null
}

/** Grava um evento de consentimento. Nunca altera eventos antigos. */
export async function recordConsentEvent(
  db: SupabaseClient,
  args: RecordConsentArgs
): Promise<void> {
  const { error } = await db.from('contact_consent_events').insert({
    account_id: args.accountId,
    contact_id: args.contactId,
    kind: args.kind,
    status: args.status,
    source: args.source,
    keyword: args.keyword ?? null,
    campaign_id: args.campaignId ?? null,
    action_id: args.actionId ?? null,
  })
  if (error) {
    throw new Error(`Falha ao gravar consentimento: ${error.message}`)
  }
}

/**
 * Chamado pelo webhook a cada mensagem recebida. Se a mensagem for
 * SAIR, PARAR ou CANCELAR, grava o opt-out de marketing e devolve a
 * palavra. Não lança erro: uma falha aqui não pode derrubar o
 * processamento da mensagem recebida.
 */
export async function recordOptOutIfKeyword(
  db: SupabaseClient,
  args: { accountId: string; contactId: string; text: string | null | undefined }
): Promise<string | null> {
  const keyword = detectOptOutKeyword(args.text)
  if (!keyword) return null
  try {
    await recordConsentEvent(db, {
      accountId: args.accountId,
      contactId: args.contactId,
      kind: 'marketing',
      status: 'opt_out',
      source: 'whatsapp_inbound',
      keyword,
    })
    return keyword
  } catch (err) {
    console.error(
      '[campaigns] falha ao registrar opt-out:',
      err instanceof Error ? err.message : err
    )
    return null
  }
}
