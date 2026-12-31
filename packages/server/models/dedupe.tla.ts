// Model of `dedupeByClientCallId`: two identical calls (same callId, input,
// caller and confirmation token) in every order their steps can interleave.
//
//   npx tla@0.0.37 packages/server/models/dedupe.tla.ts
//
// It checks the design, not the code: keep it in step with the call route in
// src/server.ts. test/dedupe-concurrency.test.ts checks the code. It is not part
// of CI.
//
// Change one constant to see the call orders that break a rule.

type Request = 'first' | 'second'
type Step =
  | 'arriving'
  | 'locked'
  | 'missed'
  | 'confirmed'
  | 'running'
  | 'replayed'
  | 'succeeded'
  | 'failed'
  | 'refused'

/** `false`: the route before the lock, where both calls run. */
const LOCKED = true
/** `false`: two replicas with a shared store. The lock does not cover them. */
const SAME_PROCESS = true
/** `true`: a handler that goes on after its timeout. A retry runs it again. */
const HANDLER_IGNORES_TIMEOUT = false
/** `false`: a lock that is not released on errors, so the other call hangs. */
const RELEASE_ON_FAILURE = true

const step: Record<Request, Step> = { first: 'arriving', second: 'arriving' }
const holder: Record<Request, 'none' | Request> = { first: 'none', second: 'none' }
let recorded = false
let tokenUsed = false
let effects = 0

const lockOf = (r: Request): Request => (SAME_PROCESS ? 'first' : r)
const release = (r: Request) => {
  if (holder[lockOf(r)] === r) holder[lockOf(r)] = 'none'
}

export const acquire = (r: Request) => {
  if (step[r] !== 'arriving') return
  if (LOCKED) {
    if (holder[lockOf(r)] !== 'none') return
    holder[lockOf(r)] = r
  }
  step[r] = 'locked'
}

export const lookUp = (r: Request) => {
  if (step[r] !== 'locked') return
  if (recorded) {
    step[r] = 'replayed'
    release(r)
  } else step[r] = 'missed'
}

// Both calls carry the same single-use token.
export const confirm = (r: Request) => {
  if (step[r] !== 'missed') return
  if (tokenUsed) {
    step[r] = 'refused'
    if (RELEASE_ON_FAILURE) release(r)
    return
  }
  tokenUsed = true
  step[r] = 'confirmed'
}

// A glyph without requiresConfirmation goes straight on.
export const skipConfirmation = (r: Request) => {
  if (step[r] !== 'missed' || tokenUsed) return
  step[r] = 'confirmed'
}

export const startHandler = (r: Request) => {
  if (step[r] !== 'confirmed') return
  step[r] = 'running'
}

export const succeed = (r: Request) => {
  if (step[r] !== 'running') return
  effects += 1
  recorded = true
  step[r] = 'succeeded'
  release(r)
}

// The handler throws before it has any effect.
export const fail = (r: Request) => {
  if (step[r] !== 'running') return
  step[r] = 'failed'
  if (RELEASE_ON_FAILURE) release(r)
}

// The server answers 504, but a handler that ignores the signal goes on.
export const timeOut = (r: Request) => {
  if (!HANDLER_IGNORES_TIMEOUT || step[r] !== 'running') return
  effects += 1
  step[r] = 'failed'
  release(r)
}

const finished = (r: Request) => ['replayed', 'succeeded', 'failed', 'refused'].includes(step[r])

export const effectAtMostOnce = () => effects <= 1
export const neverRunTogether = () => !(step.first === 'running' && step.second === 'running')
export const nothingRunsOnceRecorded = () =>
  !(recorded && (step.first === 'running' || step.second === 'running'))
export const retryAfterSuccessIsNotRefused = () =>
  !(recorded && (step.first === 'refused' || step.second === 'refused'))
export const noRequestIsStuck = () =>
  (finished('first') && finished('second')) ||
  (['first', 'second'] as Request[]).some(
    (r) => !finished(r) && (step[r] !== 'arriving' || holder[lockOf(r)] === 'none'),
  )
