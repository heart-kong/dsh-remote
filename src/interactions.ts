/**
 * Approvals and questions of host conversations, answered in the app.
 *
 * Host side ({@link InteractionRelay}): the companion claims each
 * `approval/request` and `user-questions/request` while the app is connected,
 * pushes it, and waits for the app's answer; a request that ends on the host
 * (turn stopped, question timed out) is withdrawn. With no app connected the
 * request goes on to the host's own web UI, as before.
 *
 * App side ({@link approvalQuestion}, {@link approvalOutcome}): a tool
 * approval is shown as DSH's approval card (a question with the `approval`
 * intent), questions as DSH's question card, through the app's own
 * `userQuestions.ask` on the conversation's stand-in Agent.
 *
 * @module dsh-remote-companion/interactions
 */

import { randomUUID } from 'node:crypto'
import type { InteractionAnswer, InteractionRequest, QuestionItem } from './protocol.ts'

type Distribute<T> = T extends unknown ? Omit<T, 'id'> : never
export type NewInteraction = Distribute<InteractionRequest>

export class InteractionAborted extends Error {
  constructor(reason?: unknown) {
    super(`the request ended on the host${reason instanceof Error ? `: ${reason.message}` : ''}`)
    this.name = 'InteractionAborted'
  }
}

/** A blocking deadline on the host (DSH 0.3's `user-questions` timeout), handed over with the request. */
export interface InteractionTimeout {
  /** Time left on the deadline when the request is handed over. */
  remainingMs: number
  /** Permanently disables the deadline on the host; false when it already ended. */
  hold: () => boolean | Promise<boolean>
  /** Told the interaction's id as soon as it is in flight (to follow the host's own timeout state). */
  started?: (id: string) => void
}

interface PendingInteraction {
  request: InteractionRequest
  settle: (answer: InteractionAnswer) => void
  /** This machine's wall-clock end of the countdown; unset when there is none or it has been held. */
  deadline: number | undefined
  hold: (() => boolean | Promise<boolean>) | undefined
}

export class InteractionRelay {
  private readonly pending = new Map<string, PendingInteraction>()

  constructor(
    private readonly push: (event: 'interaction.request' | 'interaction.cancel', data: unknown) => void,
    /** Whether an app is connected to answer. */
    private readonly connected: () => boolean,
  ) {}

  get size(): number {
    return this.pending.size
  }

  /** Whether an app is connected now (so a caller may read the deadline before asking). */
  get connectedApp(): boolean {
    return this.connected()
  }

  /**
   * Hand one request to the app.
   * @param timeout the host's blocking deadline for a question, if it has one.
   * @returns the app's answer, or `undefined` when no app is connected (the caller lets the host answer).
   * @throws {InteractionAborted} when `signal` aborts first.
   */
  ask(request: NewInteraction, signal?: AbortSignal, timeout?: InteractionTimeout): Promise<InteractionAnswer> | undefined {
    if (!this.connected()) return undefined
    if (signal?.aborted === true) return Promise.reject(new InteractionAborted(signal.reason))
    const id = randomUUID()
    const full = { ...request, id } as InteractionRequest
    if (timeout !== undefined && full.kind === 'questions') full.timeout = { remainingMs: timeout.remainingMs }
    return new Promise<InteractionAnswer>((resolve, reject) => {
      const onAbort = (): void => {
        if (!this.pending.delete(id)) return
        this.push('interaction.cancel', { id })
        reject(new InteractionAborted(signal?.reason))
      }
      this.pending.set(id, {
        request: full,
        settle: (answer) => {
          signal?.removeEventListener('abort', onAbort)
          resolve(answer)
        },
        deadline: timeout === undefined ? undefined : Date.now() + timeout.remainingMs,
        hold: timeout?.hold,
      })
      signal?.addEventListener('abort', onAbort, { once: true })
      this.push('interaction.request', full)
      timeout?.started?.(id)
    })
  }

  /** An answer from the app; false when the request is gone. */
  answer(answer: InteractionAnswer): boolean {
    const entry = this.pending.get(answer.id)
    if (entry === undefined) return false
    this.pending.delete(answer.id)
    entry.settle(answer)
    // Every connected app showed it: take it down in the others.
    this.push('interaction.cancel', { id: answer.id })
    return true
  }

  /**
   * The user kept the app's question card open (pointer over it, focus, or back
   * to the conversation): disable the host's blocking deadline too.
   * @returns whether the host still had the deadline and held it.
   */
  async hold(id: string): Promise<boolean> {
    const entry = this.pending.get(id)
    if (entry?.hold === undefined) return false
    let held = false
    try { held = await entry.hold() } catch { held = false }
    // The host may have answered or withdrawn it while holdTimeout was being asked.
    if (!held || this.pending.get(id) !== entry) return false
    this.timeoutHeld(id)
    return true
  }

  /** The host's own watcher saw the deadline held (e.g. its web UI did): stop resending a countdown. */
  timeoutHeld(id: string): void {
    const entry = this.pending.get(id)
    if (entry === undefined || entry.deadline === undefined) return
    entry.deadline = undefined
    entry.hold = undefined
    if (entry.request.kind === 'questions') delete entry.request.timeout
  }

  /** Requests still waiting, for an app that (re)subscribes; countdowns are refreshed to the time left now. */
  open(): InteractionRequest[] {
    return [...this.pending.values()].map((entry) => {
      if (entry.deadline === undefined || entry.request.kind !== 'questions') return entry.request
      return { ...entry.request, timeout: { remainingMs: Math.max(0, entry.deadline - Date.now()) } }
    })
  }
}

/** DSH 0.3's `user-questions` timeout watcher, as far as the host companion needs it. */
export interface QuestionTimeoutSource {
  watchTimeout(agent: unknown, id: string, signal: AbortSignal): AsyncIterable<{ remainingMs?: number; held?: boolean }>
  holdTimeout(agent: unknown, id: string): boolean
}

/**
 * Starts following a host question's blocking deadline to hand it over with the request.
 * Returns undefined when the service is missing or has no active deadline to observe.
 */
export async function questionTimeout(
  service: QuestionTimeoutSource | undefined,
  agent: unknown,
  id: string,
  signal: AbortSignal | undefined,
  relay: Pick<InteractionRelay, 'timeoutHeld'>,
): Promise<InteractionTimeout | undefined> {
  if (service === undefined) return undefined
  const frames = service.watchTimeout(agent, id, signal ?? new AbortController().signal)[Symbol.asyncIterator]()
  const first = await frames.next()
  if (first.done === true || first.value.remainingMs === undefined) {
    await frames.return?.()
    return undefined
  }
  return {
    remainingMs: first.value.remainingMs,
    hold: () => service.holdTimeout(agent, id),
    // The host's own watcher reports when its deadline is held (its web UI may do that): keep later replays without a countdown.
    started: (interactionId) => {
      void (async () => {
        try {
          for (;;) {
            const step = await frames.next()
            if (step.done === true) break
            if (step.value.held === true) relay.timeoutHeld(interactionId)
          }
        } catch { /* the request or deadline ended */ }
      })()
    },
  }
}

/** The app's own `userQuestions` service, as far as forwarding a blocking deadline needs it. */
export interface LocalQuestions {
  ask(request: { agent: unknown; questions: unknown[]; signal: AbortSignal; timeoutMs?: number }): Promise<{ answers: Array<{ id: string; selected: string[]; custom?: string }> }>
  watchTimeout(agent: unknown, id: string, signal: AbortSignal): AsyncIterable<{ remainingMs: number } | { held: true }>
  holdTimeout(agent: unknown, id: string): boolean
}

interface QuestionRequestEvent {
  agent?: unknown
  questions: unknown[]
  signal?: AbortSignal
  timeout?: { id: string }
}

export interface TimedQuestionRequest {
  agent: unknown
  questions: unknown[]
  signal: AbortSignal
  /** Time left on the host's blocking deadline; the app's own card then counts it down. */
  timeoutMs?: number
  /** Called when the app's card holds the deadline (it also does its own `holdTimeout`). */
  onHold?: () => void
}

export interface QuestionEventContext {
  on(event: 'user-questions/request', listener: (request: QuestionRequestEvent, next: () => unknown) => unknown, options: { prepend: boolean }): () => void
}

/**
 * Shows a forwarded question through the app's own `userQuestions.ask`, with
 * the host's blocking deadline. DSH's card then counts down and holds its own
 * deadline while the user keeps it open; this forwards that hold to the host.
 */
export class LocalQuestionTimeouts {
  private readonly waiting: Array<{
    questions: LocalQuestions
    agent: unknown
    questionsList: unknown[]
    signal: AbortSignal
    onHold: (() => void) | undefined
    observed: boolean
  }> = []
  private readonly off: () => void

  constructor(
    ctx: QuestionEventContext,
    private readonly warn: (message: string) => void,
  ) {
    this.off = ctx.on('user-questions/request', (request, next) => {
      try { this.observe(request) } catch (error) { this.warn(`following a question's timeout: ${error instanceof Error ? error.message : String(error)}`) }
      return next()
    }, { prepend: true })
  }

  dispose(): void {
    this.off()
  }

  async ask(questions: LocalQuestions, request: TimedQuestionRequest): Promise<{ answers: Array<{ id: string; selected: string[]; custom?: string }> }> {
    if (request.timeoutMs === undefined || request.timeoutMs <= 0) {
      return questions.ask({ agent: request.agent, questions: request.questions, signal: request.signal })
    }
    const entry = { questions, agent: request.agent, questionsList: request.questions, signal: request.signal, onHold: request.onHold, observed: false }
    this.waiting.push(entry)
    try {
      return await questions.ask({ agent: request.agent, questions: request.questions, signal: request.signal, timeoutMs: request.timeoutMs })
    } finally {
      const index = this.waiting.indexOf(entry)
      if (index !== -1) this.waiting.splice(index, 1)
    }
  }

  /** Match the local request DSH just dispatched to the `ask` that made it, and follow its deadline. */
  private observe(request: QuestionRequestEvent): void {
    const id = request.timeout?.id
    if (id === undefined || request.agent === undefined) return
    const entry = this.waiting.find((candidate) => !candidate.observed && candidate.agent === request.agent && candidate.questionsList === request.questions)
    if (entry === undefined || entry.onHold === undefined) return
    entry.observed = true
    const signal = request.signal ?? entry.signal
    const onHold = entry.onHold
    void (async () => {
      let held = false
      try {
        for await (const frame of entry.questions.watchTimeout(entry.agent, id, signal)) {
          if ('held' in frame && !held) {
            held = true
            onHold()
          }
        }
      } catch (error) {
        if (!signal.aborted) this.warn(`following a question's timeout: ${error instanceof Error ? error.message : String(error)}`)
      }
    })()
  }
}

/** Labels of the approval card's actions (also its answer values). */
export const ALLOW = 'Allow'
export const REJECT = 'Reject'

/** A host tool approval as DSH's approval card. */
export function approvalQuestion(alias: string, request: Extract<InteractionRequest, { kind: 'approval' }>): QuestionItem {
  const detail = request.reason ?? request.displayReason?.en ?? `${request.toolName} needs your permission to run.`
  return {
    id: 'approval',
    header: 'Permission',
    question: `Allow ${request.toolName} on ${alias}?`,
    detail,
    options: [{ label: ALLOW }, { label: REJECT }],
    intent: {
      kind: 'approval',
      approve: ALLOW,
      reject: REJECT,
      subject: { name: `${request.toolName} on ${alias}` },
      display: {
        question: { en: `Allow ${request.toolName} on ${alias}?` },
        detail: request.displayReason ?? { en: detail },
      },
    },
  }
}

/** The approval card's answer as the host's approval outcome. */
export function approvalOutcome(answer: { answers: Array<{ id: string; selected: string[] }> }): 'allowed-once' | 'rejected' {
  return answer.answers.some((item) => item.selected.includes(ALLOW)) ? 'allowed-once' : 'rejected'
}
