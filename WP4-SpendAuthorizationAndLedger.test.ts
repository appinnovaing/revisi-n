// =============================================================================
// AICF v5.2 — WP4 — Tests: LLMCallLedger + SpendAuthorization + PrimaryModelPolicy
// + SpendLedger (herméticos, offline, US$0 — mocks/tmpdirs, cero red)
// =============================================================================
import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import {
  openLLMCallLedgerStore,
  recordLedgerEntryBestEffort,
  getLLMCallLedgerStore,
  _resetLLMCallLedgerForTests,
  resolveLedgerDbPath,
  type LLMCallLedgerEntry,
} from '../LLMCallLedger'
import {
  evaluateSpendAuthorization,
  loadSpendAuthorizationDocument,
  estimateCallCostUsd,
  resolveSpendAuthorizationPath,
} from '../SpendAuthorization'
import {
  resolvePrimaryModelRouting,
  getPrimaryModelStatus,
  PRIMARY_MODEL,
  FREE_ALIAS,
} from '../PrimaryModelPolicy'
import {
  openSpendLedgerStore,
  SpendLedgerError,
  _resetSpendLedgerForTests,
} from '../SpendLedger'

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

let tmpDir: string

function tmp(name: string): string {
  return path.join(tmpDir, name)
}

function writeSpendDoc(obj: unknown, name = 'spend-authorization.json'): string {
  const p = tmp(name)
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf-8')
  return p
}

const VALID_DOC = {
  schemaVersion: 1,
  version: 'TEST-2026-12-01',
  provider: 'deepseek',
  model: 'deepseek/deepseek-v4-flash',
  stages: ['lessons'],
  maxBudgetUsd: 0.5,
  validFrom: '2026-11-01T00:00:00Z',
  validUntil: '2026-12-31T23:59:59Z',
  approvedBy: 'Operador (test)',
  approvedAt: '2026-11-30T10:00:00Z',
  tariffs: {
    pricePerMillionInputUsd: 0.06,
    pricePerMillionOutputUsd: 0.18,
    tariffSourceUrl: 'https://api-docs.deepseek.com/quick_start/pricing',
  },
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp4-test-'))
  _resetLLMCallLedgerForTests()
  _resetSpendLedgerForTests()
  delete process.env.AICF_CALL_LEDGER_DB_PATH
  delete process.env.AICF_SPEND_AUTHORIZATION_PATH
})

afterEach(() => {
  _resetLLMCallLedgerForTests()
  _resetSpendLedgerForTests()
  fs.rmSync(tmpDir, { recursive: true, force: true })
  delete process.env.AICF_CALL_LEDGER_DB_PATH
  delete process.env.AICF_SPEND_AUTHORIZATION_PATH
})

// -----------------------------------------------------------------------------
// LLMCallLedger
// -----------------------------------------------------------------------------

describe('WP4 — LLMCallLedger (libro mayor durable de llamadas)', () => {
  test('L1. registra una entrada exitosa con tokens y la recupera', async () => {
    const store = await openLLMCallLedgerStore(tmp('ledger.db'))
    const entry: LLMCallLedgerEntry = {
      callId: 'c-1',
      jobId: 'job-1',
      stage: 'lessons',
      modelRequested: 'aicf-default',
      modelServed: 'gemini/gemini-3.6-flash',
      modelGroup: 'aicf-default',
      ok: true,
      httpStatus: 200,
      finishReason: 'stop',
      promptTokens: 1_000,
      completionTokens: 2_500,
      totalTokens: 3_500,
      durationMs: 12_345,
      contentChars: 9_800,
    }
    const res = store.recordLedgerEntry(entry)
    expect(res.recorded).toBe(true)
    expect(res.idempotent).toBe(false)

    const entries = store.getLedgerEntries({ jobId: 'job-1' })
    expect(entries.length).toBe(1)
    expect(entries[0].modelServed).toBe('gemini/gemini-3.6-flash')
    expect(entries[0].completionTokens).toBe(2_500)

    const totals = store.getLedgerTotals({ jobId: 'job-1' })
    expect(totals.calls).toBe(1)
    expect(totals.okCalls).toBe(1)
    expect(totals.totalTokens).toBe(3_500)
    store.close()
  })

  test('L2. idempotente por call_id — re-registrar NO duplica', async () => {
    const store = await openLLMCallLedgerStore(tmp('ledger.db'))
    const e: LLMCallLedgerEntry = { callId: 'c-dup', modelRequested: 'aicf-default', ok: true, durationMs: 10 }
    expect(store.recordLedgerEntry(e).idempotent).toBe(false)
    expect(store.recordLedgerEntry(e).idempotent).toBe(true)
    expect(store.getLedgerTotals().calls).toBe(1)
    store.close()
  })

  test('L3. durable entre "restarts" — un NUEVO store sobre el mismo archivo ve los datos', async () => {
    const dbPath = tmp('ledger.db')
    const s1 = await openLLMCallLedgerStore(dbPath)
    s1.recordLedgerEntry({ callId: 'c-durable', jobId: 'j-d', modelRequested: 'aicf-default', ok: false, httpStatus: 429, errorCode: 'RATE_LIMIT', durationMs: 42 })
    s1.close()
    // "restart": nueva conexion, mismo archivo
    const s2 = await openLLMCallLedgerStore(dbPath)
    const entries = s2.getLedgerEntries({})
    expect(entries.length).toBe(1)
    expect(entries[0].ok).toBe(false)
    expect(entries[0].httpStatus).toBe(429)
    expect(s2.getLedgerTotals().failedCalls).toBe(1)
    s2.close()
  })

  test('L4. recordLedgerEntryBestEffort JAMAS lanza (argumento invalido absorbido)', async () => {
    process.env.AICF_CALL_LEDGER_DB_PATH = tmp('ledger.db')
    expect(await recordLedgerEntryBestEffort({ callId: '', modelRequested: 'x', ok: true, durationMs: 1 })).toBe(false)
    expect(await recordLedgerEntryBestEffort({ callId: 'ok-1', modelRequested: 'aicf-default', ok: true, durationMs: 1 })).toBe(true)
  })

  test('L5. fail-soft observacional: apertura impossible → null (degradado), sin throw', async () => {
    process.env.AICF_CALL_LEDGER_DB_PATH = '/proc/definitivamente/no/escribible/ledger.db'
    expect(await getLLMCallLedgerStore()).toBeNull()
    // y el best-effort devuelve false sin romper nada
    expect(await recordLedgerEntryBestEffort({ callId: 'x', modelRequested: 'm', ok: true, durationMs: 1 })).toBe(false)
  })

  test('L6. rejecta entradas invalidas (callId/modelRequested/durationMs)', async () => {
    const store = await openLLMCallLedgerStore(tmp('ledger.db'))
    expect(() => store.recordLedgerEntry({ callId: 'a', modelRequested: '', ok: true, durationMs: 1 })).toThrow()
    expect(() => store.recordLedgerEntry({ callId: 'a', modelRequested: 'm', ok: true, durationMs: -5 })).toThrow()
    store.close()
  })

  test('L7. resolveLedgerDbPath honra AICF_CALL_LEDGER_DB_PATH y LLM_BUDGET_DB_PATH', async () => {
    process.env.AICF_CALL_LEDGER_DB_PATH = '/tmp/a/b.db'
    expect(resolveLedgerDbPath()).toBe('/tmp/a/b.db')
    delete process.env.AICF_CALL_LEDGER_DB_PATH
    process.env.LLM_BUDGET_DB_PATH = '/tmp/c/d.db'
    expect(resolveLedgerDbPath()).toBe('/tmp/c/d.db')
    delete process.env.LLM_BUDGET_DB_PATH
  })
})

// -----------------------------------------------------------------------------
// SpendAuthorization (Plano B)
// -----------------------------------------------------------------------------

describe('WP4 — SpendAuthorization (plano B: autorización de gasto)', () => {
  test('S1. SIN documento (estado por defecto del repo) → NO_DOCUMENT, no autorizado, US$0', async () => {
    const ev = evaluateSpendAuthorization({
      provider: 'deepseek',
      model: 'deepseek/deepseek-v4-flash',
      stage: 'lessons',
      docPath: tmp('no-existe.json'),
    })
    expect(ev.state).toBe('NO_DOCUMENT')
    expect(ev.authorized).toBe(false)
    expect(ev.maxBudgetUsd).toBe(0)
    expect(ev.document).toBeNull()
  })

  test('S2. documento VIGENTE y coincidente → AUTHORIZED con presupuesto', async () => {
    const p = writeSpendDoc(VALID_DOC)
    const ev = evaluateSpendAuthorization({ provider: 'deepseek', model: 'deepseek/deepseek-v4-flash', stage: 'lessons', docPath: p, now: new Date('2026-12-01T00:00:00Z') })
    expect(ev.state).toBe('AUTHORIZED')
    expect(ev.authorized).toBe(true)
    expect(ev.maxBudgetUsd).toBe(0.5)
    expect(ev.document?.tariffs.pricePerMillionOutputUsd).toBe(0.18)
  })

  test('S3. EXPIRADO → fail-closed', async () => {
    const p = writeSpendDoc(VALID_DOC)
    const ev = evaluateSpendAuthorization({ provider: 'deepseek', model: 'deepseek/deepseek-v4-flash', stage: 'lessons', docPath: p, now: new Date('2027-01-01T00:00:00Z') })
    expect(ev.state).toBe('EXPIRED')
    expect(ev.authorized).toBe(false)
  })

  test('S4. provider/modelo/etapa que NO coinciden → mismatch fail-closed (sin autorizar "de facto")', async () => {
    const p = writeSpendDoc(VALID_DOC)
    expect(evaluateSpendAuthorization({ provider: 'groq', model: 'deepseek/deepseek-v4-flash', stage: 'lessons', docPath: p }).state).toBe('PROVIDER_MISMATCH')
    expect(evaluateSpendAuthorization({ provider: 'deepseek', model: 'deepseek/otro-modelo', stage: 'lessons', docPath: p }).state).toBe('MODEL_MISMATCH')
    expect(evaluateSpendAuthorization({ provider: 'deepseek', model: 'deepseek/deepseek-v4-flash', stage: 'assessment', docPath: p }).state).toBe('STAGE_MISMATCH')
  })

  test('S5. documento ILEGIBLE (JSON roto) → UNREADABLE fail-closed', async () => {
    const p = tmp('broken.json')
    fs.writeFileSync(p, '{ esto no es json', 'utf-8')
    expect(loadSpendAuthorizationDocument(p).status).toBe('UNREADABLE')
    expect(evaluateSpendAuthorization({ provider: 'deepseek', model: 'deepseek/deepseek-v4-flash', stage: 'lessons', docPath: p }).state).toBe('UNREADABLE')
  })

  test('S6. documento INVALIDO (campos ausentes / fechas sin zona horaria) → INVALID_DOCUMENT', async () => {
    const p = writeSpendDoc({ ...VALID_DOC, maxBudgetUsd: 'gratis' })
    const loaded = loadSpendAuthorizationDocument(p)
    expect(loaded.status).toBe('INVALID_DOCUMENT')
    expect((loaded.defects ?? []).length).toBeGreaterThan(0)

    const p2 = writeSpendDoc({ ...VALID_DOC, validUntil: '2026-12-31T23:59:59' }, 'no-tz.json')
    expect(loadSpendAuthorizationDocument(p2).status).toBe('INVALID_DOCUMENT')
  })

  test('S7. estimation de coste con tarifas del documento; no estimable → null', async () => {
    const est = estimateCallCostUsd({ tariffs: VALID_DOC.tariffs, promptTokens: 1_000_000, completionTokens: 1_000_000 })
    expect(est).not.toBeNull()
    expect(est!.estimatedCostUsd).toBeCloseTo(0.24, 6) // 0.06 + 0.18
    expect(estimateCallCostUsd({ tariffs: { ...VALID_DOC.tariffs, pricePerMillionInputUsd: Number.NaN }, promptTokens: 1, completionTokens: 1 })).toBeNull()
    expect(estimateCallCostUsd({ tariffs: VALID_DOC.tariffs, promptTokens: -1, completionTokens: 1 })).toBeNull()
  })

  test('S8. free-only-approval.json NO se consulta como autorización de gasto (separación de planos)', async () => {
    // El path por defecto NO es el approval F4.5: es spend-authorization.json
    expect(resolveSpendAuthorizationPath()).not.toContain('free-only-approval')
    // Y sin documento propio, DeepSeek tier paid del approval histórico NO autoriza nada:
    const ev = evaluateSpendAuthorization({ provider: 'deepseek', model: 'deepseek/deepseek-v4-flash', stage: 'lessons', docPath: tmp('inexistente.json') })
    expect(ev.authorized).toBe(false)
  })
})

// -----------------------------------------------------------------------------
// PrimaryModelPolicy
// -----------------------------------------------------------------------------

describe('WP4 — PrimaryModelPolicy (DeepSeek principal + pausa/reanudación)', () => {
  test('P1. declaración del modelo principal: DeepSeek para lecciones (ADN del producto)', async () => {
    expect(PRIMARY_MODEL.id).toBe('deepseek/deepseek-v4-flash')
    expect(PRIMARY_MODEL.provider).toBe('deepseek')
    expect(PRIMARY_MODEL.stages).toContain('lessons')
    expect(FREE_ALIAS).toBe('aicf-default')
  })

  test('P2. SIN autorización de gasto → PRIMARY_PAID_PAUSED con alias gratuito + política nombrada', async () => {
    const r = resolvePrimaryModelRouting({ stage: 'lessons', docPath: tmp('no-existe.json') })
    expect(r.route).toBe('PRIMARY_PAID_PAUSED')
    expect(r.model).toBe('aicf-default')
    expect(r.pausedPolicy).toBe('OPERATOR_DECISION_C_OPTION_B')
    expect(r.spendAuthorization?.state).toBe('NO_DOCUMENT')
    expect(r.resumeHint).toBeTruthy()
  })

  test('P3. CON autorización vigente → PRIMARY con DeepSeek EXPLÍCITO (nunca el alias)', async () => {
    const p = writeSpendDoc(VALID_DOC)
    const r = resolvePrimaryModelRouting({ stage: 'lessons', docPath: p, now: new Date('2026-12-01T00:00:00Z') })
    expect(r.route).toBe('PRIMARY')
    expect(r.model).toBe('deepseek/deepseek-v4-flash')
    expect(r.spendAuthorization?.authorized).toBe(true)
  })

  test('P4. etapa NO principal → NOT_PRIMARY_STAGE sin cambiar el modelo del caller', async () => {
    const r = resolvePrimaryModelRouting({ stage: 'assessment', docPath: tmp('no-existe.json') })
    expect(r.route).toBe('NOT_PRIMARY_STAGE')
    expect(r.model).toBeNull()
  })

  test('P5. getPrimaryModelStatus expone el estado pausado visible (US$0 vigente)', async () => {
    const st = getPrimaryModelStatus(new Date('2026-12-01T00:00:00Z'), tmp('no-existe.json'))
    expect(st.paused).toBe(true)
    expect(st.routing.route).toBe('PRIMARY_PAID_PAUSED')
    expect(st.primaryModel.id).toBe('deepseek/deepseek-v4-flash')
  })

  test('P6. autorización EXPIRADA → sigue PAUSED (fail-closed; la histórica no autoriza hoy)', async () => {
    const p = writeSpendDoc({ ...VALID_DOC, validUntil: '2026-11-15T00:00:00Z' })
    const r = resolvePrimaryModelRouting({ stage: 'lessons', docPath: p, now: new Date('2026-12-01T00:00:00Z') })
    expect(r.route).toBe('PRIMARY_PAID_PAUSED')
    expect(r.spendAuthorization?.state).toBe('EXPIRED')
  })
})

// -----------------------------------------------------------------------------
// SpendLedger (reserva monetaria)
// -----------------------------------------------------------------------------

describe('WP4 — SpendLedger (reserva monetaria fail-closed)', () => {
  test('M1. coste NO estimable → la llamada NO se ejecuta (COST_NOT_ESTIMABLE)', async () => {
    const store = await openSpendLedgerStore(tmp('spend.db'))
    try {
      store.reserveSpend({ reservationId: 'r1', jobId: 'j1', provider: 'deepseek', model: 'deepseek/deepseek-v4-flash', stage: 'lessons', estimatedCostUsd: null, authorizedBudgetUsd: 1 })
      expect.unreachable()
    } catch (err) {
      expect(err).toBeInstanceOf(SpendLedgerError)
      expect((err as SpendLedgerError).code).toBe('COST_NOT_ESTIMABLE')
    }
    store.close()
  })

  test('M2. presupuesto agotado → SPEND_BUDGET_EXCEEDED antes de la llamada (pausa, no proveedor alternativo)', async () => {
    const store = await openSpendLedgerStore(tmp('spend.db'))
    store.reserveSpend({ reservationId: 'r-ok', jobId: 'j1', provider: 'deepseek', model: 'deepseek/deepseek-v4-flash', stage: 'lessons', estimatedCostUsd: 0.5, authorizedBudgetUsd: 1 })
    try {
      store.reserveSpend({ reservationId: 'r-excede', jobId: 'j1', provider: 'deepseek', model: 'deepseek/deepseek-v4-flash', stage: 'lessons', estimatedCostUsd: 0.6, authorizedBudgetUsd: 1 })
      expect.unreachable()
    } catch (err) {
      expect((err as SpendLedgerError).code).toBe('SPEND_BUDGET_EXCEEDED')
    }
    store.close()
  })

  test('M3. commit con coste real; idempotente; overshoot visible', async () => {
    const store = await openSpendLedgerStore(tmp('spend.db'))
    store.reserveSpend({ reservationId: 'r1', jobId: 'j1', provider: 'deepseek', model: 'deepseek/deepseek-v4-flash', stage: 'lessons', estimatedCostUsd: 0.01, authorizedBudgetUsd: 1 })
    const c1 = store.commitSpend('r1', 0.012)
    expect(c1.actualCostUsd).toBe(0.012)
    expect(c1.overshot).toBe(true)
    const c2 = store.commitSpend('r1', 0.012) // idempotente
    expect(c2.actualCostUsd).toBe(0.012)
    const totals = store.getSpendTotals({ jobId: 'j1' })
    expect(totals.committed).toBe(0.012)
    expect(totals.reserved).toBe(0)
    store.close()
  })

  test('M4. release solo desde RESERVED; UNKNOWN_RESERVATION fail-closed', async () => {
    const store = await openSpendLedgerStore(tmp('spend.db'))
    store.reserveSpend({ reservationId: 'r-rel', jobId: 'j1', provider: 'deepseek', model: 'deepseek/deepseek-v4-flash', stage: 'lessons', estimatedCostUsd: 0.01, authorizedBudgetUsd: 1 })
    store.releaseSpend('r-rel')
    try {
      store.releaseSpend('r-rel')
    } catch (err) {
      expect((err as SpendLedgerError).code).toBe('INVALID_TRANSITION')
    }
    try {
      store.commitSpend('r-rel', 0.01)
      expect.unreachable()
    } catch (err) {
      expect((err as SpendLedgerError).code).toBe('INVALID_TRANSITION')
    }
    try {
      store.commitSpend('no-existe', 0.01)
      expect.unreachable()
    } catch (err) {
      expect((err as SpendLedgerError).code).toBe('UNKNOWN_RESERVATION')
    }
    store.close()
  })

  test('M5. ámbito global: el gasto de un job consume el presupuesto de la autorización global', async () => {
    const store = await openSpendLedgerStore(tmp('spend.db'))
    store.reserveSpend({ reservationId: 'g1', jobId: 'job-A', provider: 'deepseek', model: 'deepseek/deepseek-v4-flash', stage: 'lessons', estimatedCostUsd: 0.5, authorizedBudgetUsd: 1, scope: 'global' })
    try {
      // OTRO job, mismo ámbito global → el presupuesto compartido se agota
      store.reserveSpend({ reservationId: 'g2', jobId: 'job-B', provider: 'deepseek', model: 'deepseek/deepseek-v4-flash', stage: 'lessons', estimatedCostUsd: 0.6, authorizedBudgetUsd: 1, scope: 'global' })
      expect.unreachable()
    } catch (err) {
      expect((err as SpendLedgerError).code).toBe('SPEND_BUDGET_EXCEEDED')
    }
    store.close()
  })
})
