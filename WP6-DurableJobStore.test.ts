// =============================================================================
// AICF v5.2 — WP6 — Tests: CourseJobStore durable + StageJournal derivado
// (herméticos, offline, US$0 — tmpdirs, cero red)
// =============================================================================
import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

// El store es un SINGLETON de módulo: cada escenario usa una instancia de
// módulo FRESCA (import con query distinto = registro de módulo propio) y su
// propio tmpdir de DB via AICF_JOBS_DB_PATH. La durabilidad entre "restarts"
// se prueba abriendo una segunda instancia fresca sobre el MISMO archivo.
import type { CourseJobRequest, CourseJobArtifact, CourseJobStore as CourseJobStoreType } from '../CourseJobStore'

type Store = typeof CourseJobStoreType

let tmpDir: string
let seq = 0

const REQUEST: CourseJobRequest = {
  title: 'Curso de prueba WP6',
  locale: 'es',
  country: 'pe',
  audience: 'ingenieros',
  level: 'Intermedio',
  objective: 'Aprender WP6',
  certification: { finalExam: true, rubrics: true, certificate: true, badges: false, finalProject: true },
  contentTypes: ['pdf', 'quizzes'],
  premiumLevel: 'Premium',
  model: 'Auto',
  budget: 1.0,
  mode: 'Balanceado',
  moduleSelection: {
    mode: 'AUTO',
    effectiveModuleCount: 5,
    source: 'test',
    rationale: 'test',
  } as CourseJobRequest['moduleSelection'],
}

const ARTIFACT: CourseJobArtifact = {
  artifactId: 'art-1',
  type: 'lesson',
  format: 'markdown',
  name: 'lesson-1.md',
  sizeBytes: 1024,
  sha256: 'a'.repeat(64),
}

/** Instancia de módulo FRESCA del store (singleton propio) apuntando a dbPath. */
async function freshStore(dbPath: string): Promise<Store> {
  process.env.AICF_JOBS_DB_PATH = dbPath
  seq += 1
  const mod = (await import(`../CourseJobStore.ts?instance=${seq}-${Date.now()}-${Math.random().toString(36).slice(2)}`)) as unknown as {
    CourseJobStore: Store
  }
  return mod.CourseJobStore
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wp6-jobs-'))
})

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true })
  delete process.env.AICF_JOBS_DB_PATH
})

describe('WP6 — CourseJobStore durable (SQLite write-through + hidratación)', () => {
  test('J1. API pública preservada: create/get/update/addArtifact/addLog/estados/transiciones/hash', async () => {
    const store = await freshStore(path.join(tmpDir, 'j1.db'))
    const job = await store.create(REQUEST, 'idem-1')
    expect(job.id).toMatch(/^job-/)
    expect(job.status).toBe('pending')
    expect(job.stage).toBe('research')
    expect(job.progress).toBe(0)
    expect(job.logs.length).toBe(1)
    expect((await store.get(job.id))?.id).toBe(job.id)
    expect((await store.findByIdempotencyKey('idem-1'))?.id).toBe(job.id)
    expect(await store.size()).toBe(1)

    const updated = await store.update(job.id, { status: 'running', stage: 'curriculum' })
    expect(updated?.status).toBe('running')
    expect(updated?.stage).toBe('curriculum')
    expect(updated?.progress).toBe(20) // stage idx 1 de 10 → (2/10)*100
    expect(updated?.logs.some(l => l.includes('stage: research → curriculum'))).toBe(true)

    const withArtifact = await store.addArtifact(job.id, ARTIFACT)
    expect(withArtifact?.artifacts.length).toBe(1)
    expect(withArtifact?.artifacts[0].name).toBe('lesson-1.md')

    const withLog = await store.addLog(job.id, 'linea de prueba')
    expect(withLog?.logs.some(l => l.includes('linea de prueba'))).toBe(true)

    const failed = await store.update(job.id, { status: 'failed', error: 'no_lessons_generated' })
    expect(failed?.error).toBe('no_lessons_generated')
    expect(failed?.logs.some(l => l.includes('ERROR: no_lessons_generated'))).toBe(true)

    const job2 = await store.create(REQUEST)
    const done = await store.update(job2.id, { status: 'completed' })
    expect(done?.progress).toBe(100)
    expect(done?.completedAt).toBeTruthy()

    const mod = await import(`../CourseJobStore.ts?pure=${seq}`)
    expect(mod.isValidTransition('failed', 'pending')).toBe(true)
    expect(mod.isValidTransition('completed', 'running')).toBe(false)
    expect(mod.computeRequestHash(REQUEST)).toBe(mod.computeRequestHash({ ...REQUEST }))
  })

  test('J2. DURABLE entre "restarts": una instancia NUEVA sobre la misma DB ve el job completo', async () => {
    const dbPath = path.join(tmpDir, 'j2.db')
    const storeA = await freshStore(dbPath)
    const job = await storeA.create(REQUEST, 'idem-durable')
    await storeA.update(job.id, { status: 'running', stage: 'lessons' })
    await storeA.addArtifact(job.id, ARTIFACT)

    // "restart": instancia fresca sobre el MISMO archivo SQLite.
    const storeB = await freshStore(dbPath)
    const recovered = await storeB.get(job.id)
    expect(recovered).not.toBeNull()
    expect(recovered!.status).toBe('running')
    expect(recovered!.stage).toBe('lessons')
    expect(recovered!.artifacts.length).toBe(1)
    expect(recovered!.request.title).toBe(REQUEST.title)
    expect(recovered!.logs.some(l => l.includes('stage: research → lessons'))).toBe(true)
    expect((await storeB.findByIdempotencyKey('idem-durable'))?.id).toBe(job.id)
    expect((await storeB.list()).some(j => j.id === job.id)).toBe(true)
    expect(storeB.isDurable()).toBe(true)
  })

  test('J3. fix del 409 improve-after-restart: el request del job sobrevive al restart', async () => {
    const dbPath = path.join(tmpDir, 'j3.db')
    const storeA = await freshStore(dbPath)
    const job = await storeA.create(REQUEST)
    await storeA.update(job.id, { status: 'failed', error: 'no_lessons_generated' })
    const storeB = await freshStore(dbPath)
    const recovered = await storeB.get(job.id)
    // improve/apply requiere job.request tras un restart — antes: 409 "not in memory"
    expect(recovered?.request).toEqual(REQUEST)
  })

  test('J4. StageJournal derivado: PENDING → RUNNING → COMMITTED / FAILED por artefacto', async () => {
    const dbPath = path.join(tmpDir, 'j4.db')
    const store = await freshStore(dbPath)
    const job = await store.create(REQUEST)
    await store.update(job.id, { status: 'running', stage: 'research' })
    await store.update(job.id, { stage: 'curriculum' })
    await store.addArtifact(job.id, ARTIFACT)
    await store.update(job.id, { status: 'failed', error: 'boom' })

    const entries = await store.journalEntries(job.id)
    expect(entries.length).toBeGreaterThanOrEqual(5)
    expect(entries.some(e => e.artifactId === 'job' && e.state === 'PENDING')).toBe(true)
    expect(entries.some(e => e.artifactId === 'stage:curriculum' && e.state === 'RUNNING')).toBe(true)
    expect(entries.some(e => e.artifactId === 'art-1' && e.state === 'COMMITTED' && e.detail.includes('lesson-1.md'))).toBe(true)
    expect(entries.some(e => e.artifactId === 'job' && e.state === 'FAILED' && e.detail.includes('boom'))).toBe(true)

    // el diario también sobrevive restarts (misma DB)
    const storeB = await freshStore(dbPath)
    const entries2 = await storeB.journalEntries(job.id)
    expect(entries2.length).toBe(entries.length)
    expect(entries2.some(e => e.state === 'FAILED')).toBe(true)
  })

  test('J5. estados PAUSED y RETRYABLE registrados por el diario', async () => {
    const dbPath = path.join(tmpDir, 'j5.db')
    const store = await freshStore(dbPath)
    const job = await store.create(REQUEST)
    await store.update(job.id, { status: 'running', stage: 'lessons' })
    await store.update(job.id, { status: 'paused' })
    await store.update(job.id, { status: 'running' })
    await store.update(job.id, { status: 'retrying' })
    const entries = await store.journalEntries(job.id)
    expect(entries.some(e => e.artifactId === 'job' && e.state === 'PAUSED')).toBe(true)
    expect(entries.some(e => e.artifactId === 'job' && e.state === 'RETRYABLE')).toBe(true)
  })

  test('J6. degradación honesta: ruta de DB no escribible → memoria (isDurable false), sin romper create/update', async () => {
    const store = await freshStore('/proc/no/escribible/jobs.db')
    const job = await store.create(REQUEST)
    expect(job.id).toMatch(/^job-/)
    const updated = await store.update(job.id, { status: 'running', stage: 'curriculum' })
    expect(updated?.status).toBe('running')
    expect(store.isDurable()).toBe(false)
  })

  test('J7. delete/clear limpian también lo durable', async () => {
    const dbPath = path.join(tmpDir, 'j7.db')
    const storeA = await freshStore(dbPath)
    const job = await storeA.create(REQUEST)
    const job2 = await storeA.create(REQUEST)
    await storeA.delete(job.id)
    expect(await storeA.get(job.id)).toBeNull()
    const storeB = await freshStore(dbPath)
    expect(await storeB.get(job.id)).toBeNull()
    expect(await storeB.get(job2.id)).not.toBeNull()
  })
})
