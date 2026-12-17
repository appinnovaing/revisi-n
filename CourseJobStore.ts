// =============================================================================
// AICF V3/v5.2 — Épica 6 — Course Job Store — WP6: DURABLE (SQLite write-through)
// =============================================================================
// WP6 (docs/WP1-P0-SAFETY.md §7): "durable JobStore replaces the in-memory
// CourseJobStore (fixes improve-after-restart 409)" + StageJournal derivado.
//
// DISEÑO:
//   - API PÚBLICA IDÉNTICA a la implementación in-memory previa (el worker
//     FROZEN y todos los consumidores no cambian NI UNA línea).
//   - Write-through: cada mutación (create/update/addArtifact/addLog/delete/
//     clear) se persiste en SQLite (tabla `course_jobs`, fila = JSON completo
//     del job) ANTES de confirmarse en memoria. Un fallo de persistencia se
//     REGISTRA y el store queda DEGRADADO a memoria (comportamiento previo =
//     estado conocido; jamás rompe la generación — el job store es estado,
//     no un guard de seguridad).
//   - Read-through/hidratación: la primera operación hidrata la memoria desde
//     SQLite → los jobs SOBREVIVEN reinicios del proceso. El 409 de
//     improve/apply tras restart queda resuelto.
//   - Diario WP6: cada mutación registra entradas derivadas en
//     `course_job_journal` (ver journal/StageJournal.ts) — best-effort.
//   - Patrón SQLite del código base: `bun:sqlite` import dinámico
//     webpackIgnore, busy_timeout 5000, journal rollback (sin WAL).
//
// Ruta de DB: AICF_JOBS_DB_PATH (tests) o `db/course-jobs.db` (bind-mount
// persistente ./db del compose — misma convención que llm-budget.db).
// =============================================================================
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { Database } from 'bun:sqlite' // type-only: se borra en runtime (bun-types)
import { logger } from '@/lib/ai/logger'
import type { ModuleSelectionConfig } from './ModuleSelectionContract'
import { StageJournal, STAGE_JOURNAL_SCHEMA_SQL, type StageJournalEntry } from './journal/StageJournal'

export type CourseJobStage = 'research' | 'curriculum' | 'modules' | 'lessons' | 'assessment' | 'slides' | 'quality' | 'documents' | 'export' | 'finish'

export const STAGE_ORDER: CourseJobStage[] = ['research', 'curriculum', 'modules', 'lessons', 'assessment', 'slides', 'quality', 'documents', 'export', 'finish']

export type CourseJobStatus = 'pending' | 'queued' | 'running' | 'retrying' | 'paused' | 'completed' | 'failed' | 'cancelled'

const VALID_TRANSITIONS: Record<CourseJobStatus, CourseJobStatus[]> = {
  pending: ['queued', 'running', 'cancelled'],
  queued: ['running', 'cancelled'],
  running: ['paused', 'completed', 'failed', 'retrying', 'cancelled'],
  retrying: ['running', 'failed', 'cancelled'],
  paused: ['running', 'cancelled'],
  completed: [],
  failed: ['pending', 'cancelled'],
  cancelled: [],
}

export function isValidTransition(from: CourseJobStatus, to: CourseJobStatus): boolean {
  return VALID_TRANSITIONS[from]?.includes(to) ?? false
}

export interface CourseJobArtifact {
  artifactId: string
  type: string
  format: string
  name: string
  sizeBytes: number
  sha256: string
}

export interface CourseJobCheckpoint {
  stage: CourseJobStage
  data: Record<string, unknown>
}

export interface CourseJobRequest {
  title: string
  locale: string
  country: string
  audience: string
  level: 'Principiante' | 'Intermedio' | 'Avanzado' | 'Experto'
  objective: string
  certification: { finalExam: boolean; rubrics: boolean; certificate: boolean; badges: boolean; finalProject: boolean }
  contentTypes: Array<'pdf' | 'presentation' | 'videos' | 'scripts' | 'quizzes' | 'labs' | 'cases' | 'templates' | 'resources' | 'prompts'>
  premiumLevel: 'Standard' | 'Premium' | 'Enterprise'
  model: 'Auto' | 'Groq' | 'Gemini' | 'Claude' | 'OpenAI' | 'OpenRouter'
  budget: number
  mode: 'Rápido' | 'Balanceado' | 'Premium' | 'Investigación profunda'
  modules?: number
  // WP2.1 — contrato canónico AUTO/MANUAL. RESUELTO EN SERVIDOR por
  // /api/generate-course (resolveModuleSelection) y adjuntado aquí; el
  // worker lo exige fail-closed (ausencia/invalidación → job failed
  // 'module_selection_missing'/'module_selection_invalid' ANTES de cualquier
  // etapa). Compatibilidad: campo ADITIVO y opcional en el tipo — las
  // peticiones pre-WP2.1 almacenadas siguen tipando, pero su re-ejecución
  // (improve/apply) fallará explícitamente (documentado en el informe de
  // compatibilidad; el mensaje indica regenerar desde el dashboard).
  moduleSelection?: ModuleSelectionConfig
  commercialObjective?: string
}

// -----------------------------------------------------------------------------
// WP2.2 - Resumen del diseño de aprendizaje para el registro del job (campo
// ADITIVO y opcional en CourseJob; lo actualiza la API propia de
// aprobación/rechazo learning-design/route.ts cuando el operador decide - el
// worker NO lo toca). La fuente duradera del diseño es learning-design.json
// + el bloque learningDesign del manifest; este resumen es observacional.
// -----------------------------------------------------------------------------
export interface LearningDesignJobSummary {
  learningDesignVersion: string
  designHash: string
  outcomeCount: number
  criteriaCount: number
  decision?: 'APPROVED' | 'REJECTED'
  reviewerReported?: string
  reason?: string
  decidedAt?: string
}

// -----------------------------------------------------------------------------
// WP2.3 - Resumen del Curriculum Blueprint para el registro del job (campo
// ADITIVO y opcional en CourseJob; lo actualiza la API propia de aprobación
// curriculum-blueprint/route.ts cuando el operador decide — el worker NO lo
// toca). La fuente duradera del blueprint es curriculum-blueprint.json
// + curriculum-blueprint-approval.json; este resumen es observacional (patrón
// learningDesign de WP2.2).
// -----------------------------------------------------------------------------
export interface CurriculumBlueprintJobSummary {
  curriculumBlueprintVersion: string
  blueprintVersion: number
  blueprintHash: string
  moduleCount: number
  lessonCount: number
  objectiveCount: number
  decision?: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVERT_TO_AUTO'
  reviewerReported?: string
  reason?: string
  decidedAt?: string
}

export interface CourseJob {
  id: string
  courseId: string
  idempotencyKey?: string
  status: CourseJobStatus
  stage: CourseJobStage
  progress: number
  startedAt: string
  updatedAt: string
  completedAt?: string
  error?: string
  checkpoint: CourseJobCheckpoint
  artifacts: CourseJobArtifact[]
  logs: string[]
  request: CourseJobRequest
  // WP2.2 - resumen del diseño de aprendizaje (aditivo; ver LearningDesignJobSummary).
  learningDesign?: LearningDesignJobSummary
  // WP2.3 - resumen del Curriculum Blueprint (aditivo; ver CurriculumBlueprintJobSummary).
  curriculumBlueprint?: CurriculumBlueprintJobSummary
}

export function computeRequestHash(request: CourseJobRequest): string {
  // WP2.1: la cantidad efectiva aprobada forma parte de la identidad de la
  // petición (dos briefs idénticos con cantidades aprobadas distintas SON
  // peticiones distintas). Campo aditivo — documentado en compatibilidad.
  const canonical = JSON.stringify({ title: request.title, locale: request.locale, country: request.country, audience: request.audience, level: request.level, modules: request.modules ?? 5, moduleSelectionEffectiveModuleCount: request.moduleSelection?.effectiveModuleCount ?? null })
  return createHash('sha256').update(canonical).digest('hex')
}

// -----------------------------------------------------------------------------
// WP6 — SQLite durable (esquema + helpers)
// -----------------------------------------------------------------------------

const JOBS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS course_jobs (
  job_id           TEXT PRIMARY KEY,
  course_id        TEXT NOT NULL,
  idempotency_key  TEXT,
  status           TEXT NOT NULL,
  stage            TEXT NOT NULL,
  started_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  job_json         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_course_jobs_idempotency_key
  ON course_jobs(idempotency_key);
`

const BUSY_TIMEOUT_MS = 5_000

/** Ruta de DB de jobs: AICF_JOBS_DB_PATH o db/course-jobs.db (cwd). */
export function resolveJobsDbPath(): string {
  const fromEnv = process.env.AICF_JOBS_DB_PATH?.trim()
  if (fromEnv) return path.resolve(fromEnv)
  return path.resolve(process.cwd(), 'db', 'course-jobs.db')
}

interface JobRow {
  job_id: string
  job_json: string
}

class CourseJobStoreImpl {
  private readonly jobs = new Map<string, CourseJob>()
  /** Conexión SQLite (perezosa). null = degradado a memoria (fallo registrado). */
  private db: Database | null = null
  private dbInit: Promise<void> | null = null
  private journal: StageJournal | null = null
  private hydrated = false

  /** Inicialización perezosa + hidratación (una sola vez por proceso). */
  private ensureDb(): Promise<void> {
    if (this.dbInit) return this.dbInit
    this.dbInit = (async () => {
      try {
        const dbPath = resolveJobsDbPath()
        fs.mkdirSync(path.dirname(dbPath), { recursive: true })
        const { Database: Db } = await import(/* webpackIgnore: true */ 'bun:sqlite')
        this.db = new Db(dbPath) as Database
        this.db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
        this.db.exec(JOBS_SCHEMA_SQL)
        this.db.exec(STAGE_JOURNAL_SCHEMA_SQL)
        this.journal = new StageJournal(this.db)
        // Hidratación read-through: los jobs de ejecuciones ANTERIORES vuelven
        // a estar disponibles (fix del 409 improve-after-restart).
        const rows = this.db.query('SELECT job_id, job_json FROM course_jobs').all() as JobRow[]
        for (const row of rows) {
          try {
            const job = JSON.parse(row.job_json) as CourseJob
            if (job && typeof job.id === 'string' && !this.jobs.has(job.id)) {
              this.jobs.set(job.id, job)
            }
          } catch {
            logger.warn({ jobId: row.job_id }, 'CourseJobStore: fila durable ilegible ignorada (hidratación)')
          }
        }
        this.hydrated = true
        logger.info({ dbPath, hydratedJobs: rows.length }, 'WP6: CourseJobStore DURABLE inicializado (jobs hidratados desde SQLite)')
      } catch (err) {
        // Degradación HONESTA a memoria (comportamiento previo al WP6): el
        // fallo queda REGISTRADO y visible; la generación no se rompe.
        this.db = null
        this.journal = null
        logger.error({ error: err instanceof Error ? err.message : String(err) }, 'WP6: CourseJobStore durable NO disponible — DEGRADADO a memoria (los jobs NO sobreviven reinicios en este proceso)')
      }
    })()
    return this.dbInit
  }

  /** Persiste el job completo (write-through). Best-effort registrado. */
  private persist(job: CourseJob): void {
    if (!this.db) return
    try {
      this.db.run(
        `INSERT INTO course_jobs (job_id, course_id, idempotency_key, status, stage, started_at, updated_at, job_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET course_id = excluded.course_id, idempotency_key = excluded.idempotency_key, status = excluded.status, stage = excluded.stage, updated_at = excluded.updated_at, job_json = excluded.job_json`,
        job.id,
        job.courseId,
        job.idempotencyKey ?? null,
        job.status,
        job.stage,
        job.startedAt,
        job.updatedAt,
        JSON.stringify(job),
      )
    } catch (err) {
      logger.error({ jobId: job.id, error: err instanceof Error ? err.message : String(err) }, 'WP6: fallo al persistir job (degradado — la mutación en memoria SÍ ocurrió)')
    }
  }

  private record(jobId: string, artifactId: string, stage: string, state: Parameters<StageJournal['record']>[3], detail: string): void {
    this.journal?.record(jobId, artifactId, stage, state, detail)
  }

  async create(request: CourseJobRequest, idempotencyKey?: string): Promise<CourseJob> {
    await this.ensureDb()
    const ts = Date.now().toString(36)
    const rand = Math.random().toString(36).slice(2, 6)
    const id = `job-${ts}-${rand}`
    const courseId = `course-${ts}-${rand}`
    const now = new Date().toISOString()
    const job: CourseJob = { id, courseId, idempotencyKey, status: 'pending', stage: 'research', progress: 0, startedAt: now, updatedAt: now, checkpoint: { stage: 'research', data: {} }, artifacts: [], logs: [`[${now}] Job created for "${request.title}"`], request }
    this.jobs.set(id, job)
    this.persist(job)
    this.record(id, 'job', 'research', 'PENDING', `job created for "${request.title}"`)
    this.record(id, 'stage:research', 'research', 'PENDING', 'stage research pending')
    logger.info({ jobId: id, courseId, title: request.title }, 'CourseJobStore: job created')
    return job
  }

  async findByIdempotencyKey(key: string): Promise<CourseJob | null> {
    await this.ensureDb()
    for (const job of this.jobs.values()) { if (job.idempotencyKey === key) return job }
    return null
  }

  async get(id: string): Promise<CourseJob | null> {
    await this.ensureDb()
    return this.jobs.get(id) ?? null
  }

  async list(): Promise<CourseJob[]> { await this.ensureDb(); return Array.from(this.jobs.values()).sort((a, b) => b.startedAt.localeCompare(a.startedAt)) }

  async update(id: string, patch: Partial<Omit<CourseJob, 'id' | 'courseId' | 'request'>>): Promise<CourseJob | null> {
    await this.ensureDb()
    const job = this.jobs.get(id)
    if (!job) return null
    const prevStage = job.stage
    const updated: CourseJob = { ...job, ...patch, id: job.id, courseId: job.courseId, request: job.request, updatedAt: new Date().toISOString() }
    if (patch.stage && patch.stage !== prevStage) {
      const stageIdx = STAGE_ORDER.indexOf(patch.stage as CourseJobStage)
      if (stageIdx >= 0) updated.progress = Math.round(((stageIdx + 1) / STAGE_ORDER.length) * 100)
      updated.logs = [...job.logs, `[${new Date().toISOString()}] stage: ${prevStage} → ${patch.stage}`]
    }
    if (patch.status === 'completed') { updated.completedAt = new Date().toISOString(); updated.progress = 100; updated.logs = [...updated.logs, `[${updated.completedAt}] job completed`] }
    if (patch.status === 'cancelled') { updated.logs = [...updated.logs, `[${new Date().toISOString()}] job cancelled`] }
    if (patch.status === 'failed' && patch.error) { updated.logs = [...updated.logs, `[${new Date().toISOString()}] ERROR: ${patch.error}`] }
    this.jobs.set(id, updated)
    this.persist(updated)
    // Diario WP6 (derivado de lo observable):
    if (patch.stage && patch.stage !== prevStage) {
      this.record(id, `stage:${patch.stage}`, patch.stage, 'RUNNING', `stage transition ${prevStage} → ${patch.stage}`)
    }
    if (patch.status === 'running') { this.record(id, 'job', updated.stage, 'RUNNING', 'job running') }
    if (patch.status === 'completed') { this.record(id, 'job', updated.stage, 'COMMITTED', 'job completed') }
    if (patch.status === 'failed') { this.record(id, 'job', updated.stage, 'FAILED', patch.error ?? 'job failed') }
    if (patch.status === 'paused') { this.record(id, 'job', updated.stage, 'PAUSED', 'job paused') }
    if (patch.status === 'retrying') { this.record(id, 'job', updated.stage, 'RETRYABLE', 'job retrying') }
    return updated
  }

  async addArtifact(id: string, artifact: CourseJobArtifact): Promise<CourseJob | null> {
    await this.ensureDb()
    const job = this.jobs.get(id)
    if (!job) return null
    const updated = { ...job, artifacts: [...job.artifacts, artifact], logs: [...job.logs, `[${new Date().toISOString()}] artifact: ${artifact.name} (${artifact.sizeBytes}B)`], updatedAt: new Date().toISOString() }
    this.jobs.set(id, updated)
    this.persist(updated)
    this.record(id, artifact.artifactId, updated.stage, 'COMMITTED', `artifact ${artifact.name} (${artifact.type}, ${artifact.sizeBytes}B) committed`)
    return updated
  }

  async addLog(id: string, line: string): Promise<CourseJob | null> {
    await this.ensureDb()
    const job = this.jobs.get(id)
    if (!job) return null
    const updated = { ...job, logs: [...job.logs, `[${new Date().toISOString()}] ${line}`], updatedAt: new Date().toISOString() }
    this.jobs.set(id, updated)
    this.persist(updated)
    return updated
  }

  async cancel(id: string): Promise<CourseJob | null> { return this.update(id, { status: 'cancelled' }) }
  async pause(id: string): Promise<CourseJob | null> { return this.update(id, { status: 'paused' }) }
  async resume(id: string): Promise<CourseJob | null> { const job = await this.get(id); if (!job) return null; return this.update(id, { status: 'running', stage: job.checkpoint.stage }) }
  async delete(id: string): Promise<boolean> {
    await this.ensureDb()
    const existed = this.jobs.delete(id)
    if (this.db) {
      try { this.db.run('DELETE FROM course_jobs WHERE job_id = ?', id) } catch { /* best-effort */ }
      try { this.db.run('DELETE FROM course_job_journal WHERE job_id = ?', id) } catch { /* best-effort */ }
    }
    return existed
  }
  async clear(): Promise<void> {
    await this.ensureDb()
    this.jobs.clear()
    if (this.db) {
      try { this.db.run('DELETE FROM course_jobs') } catch { /* best-effort */ }
      try { this.db.run('DELETE FROM course_job_journal') } catch { /* best-effort */ }
    }
  }
  async size(): Promise<number> { await this.ensureDb(); return this.jobs.size }

  // ---------------------------------------------------------------------------
  // WP6 — accesores durables (nuevos, aditivos)
  // ---------------------------------------------------------------------------

  /** true cuando el store durable está activo (false = degradado a memoria). */
  isDurable(): boolean { return this.hydrated && this.db !== null }

  /** Diario WP6 del job (entradas completas). */
  async journalEntries(jobId: string): Promise<StageJournalEntry[]> {
    await this.ensureDb()
    return this.journal?.entries(jobId) ?? []
  }
}

export const CourseJobStore = new CourseJobStoreImpl()
