import { describe, expect, it } from 'vitest'

import {
  applyAssertedSource,
  canSendCategory,
  consentKindForSource,
  detectOptOutKeyword,
  NO_CONSENT,
  type ConsentState,
} from './consent'

describe('detectOptOutKeyword', () => {
  it.each([
    ['SAIR', 'SAIR'],
    ['sair', 'SAIR'],
    ['  Parar  ', 'PARAR'],
    ['Cancelar.', 'CANCELAR'],
    ['PARAR!!!', 'PARAR'],
  ])('reconhece "%s"', (text, expected) => {
    expect(detectOptOutKeyword(text)).toBe(expected)
  })

  it.each([
    'Quero cancelar meu pedido',
    'Não vou sair hoje',
    'parar de quê?',
    'oi',
    '',
  ])('ignora "%s", que não é só a palavra', (text) => {
    expect(detectOptOutKeyword(text)).toBeNull()
  })

  it('aceita null e undefined', () => {
    expect(detectOptOutKeyword(null)).toBeNull()
    expect(detectOptOutKeyword(undefined)).toBeNull()
  })
})

describe('consentKindForSource', () => {
  it('compra pela Hubla é consentimento transacional', () => {
    expect(consentKindForSource('checkout_hubla')).toBe('transactional')
  })

  it.each(['formulario', 'whatsapp_inbound', 'importacao'] as const)(
    '%s é opt-in de marketing',
    (source) => {
      expect(consentKindForSource(source)).toBe('marketing')
    }
  )
})

describe('applyAssertedSource', () => {
  it('registra a origem quando ainda não há evento daquele tipo', () => {
    const result = applyAssertedSource(NO_CONSENT, 'formulario')

    expect(result.shouldRecord).toBe(true)
    expect(result.state.marketing).toBe('opt_in')
  })

  it('nunca desfaz um opt-out', () => {
    const optedOut: ConsentState = { marketing: 'opt_out', transactional: null }

    const result = applyAssertedSource(optedOut, 'formulario')

    expect(result.shouldRecord).toBe(false)
    expect(result.state.marketing).toBe('opt_out')
  })

  it('não grava de novo um consentimento que já existe', () => {
    const state: ConsentState = { marketing: null, transactional: 'opt_in' }

    expect(applyAssertedSource(state, 'checkout_hubla').shouldRecord).toBe(false)
  })
})

describe('canSendCategory', () => {
  const cases: [ConsentState, boolean, boolean][] = [
    // [estado, marketing?, utilidade?]
    [{ marketing: null, transactional: null }, false, false],
    [{ marketing: 'opt_in', transactional: null }, true, true],
    [{ marketing: null, transactional: 'opt_in' }, false, true],
    [{ marketing: 'opt_out', transactional: 'opt_in' }, false, true],
    [{ marketing: 'opt_out', transactional: null }, false, false],
  ]

  it.each(cases)('%j → marketing %s, utilidade %s', (state, marketing, utility) => {
    expect(canSendCategory(state, 'Marketing')).toBe(marketing)
    expect(canSendCategory(state, 'Utility')).toBe(utility)
  })
})
