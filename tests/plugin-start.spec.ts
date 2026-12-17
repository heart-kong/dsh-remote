import { describe, expect, it, vi } from 'vitest'
import { apply } from '../src/index.ts'

class Controller {
  async create(): Promise<{ sessionId: string }> { return { sessionId: 'new' } }
  async prompt(): Promise<void> {}
  async cancel(): Promise<void> {}
  async selectModel(): Promise<void> {}
  async updateQueue(): Promise<void> {}
  async rename(): Promise<void> {}
  async attachment(): Promise<void> {}
  async fork(): Promise<{ sessionId: string }> { return { sessionId: 'child' } }
}

class Registry {
  get(): undefined { return undefined }
  async create(path: string): Promise<string> { return path }
  async resolveByPath(path: string): Promise<string | undefined> { return path }
}

/** The services are loaded by a sibling loader entry: at apply time they may not exist yet. */
function harness() {
  const services = new Map<string, unknown>()
  const cleanups: Array<() => void> = []
  const ctx = {
    logger: () => ({ info() {}, warn() {} }),
    get: (name: string) => services.get(name),
    on: () => () => {},
    emit: () => {},
    effect: (run: () => () => void) => { cleanups.push(run()) },
    provide: () => {},
    sessions: {},
  }
  // The plugin must not require either core service while it applies.
  apply(ctx as never, { hosts: [] } as never)
  return { services, dispose: () => { for (const cleanup of cleanups.reverse()) cleanup() } }
}

describe('routing waits for DSH core services', () => {
  it('does not throw when sessionController and workspaceRegistry are not provided yet', () => {
    vi.useFakeTimers()
    const app = harness()
    try {
      expect(() => { vi.advanceTimersByTime(500) }).not.toThrow()
    } finally {
      app.dispose()
      vi.useRealTimers()
    }
  })

  it('routes them once both appear, in dependency order', () => {
    vi.useFakeTimers()
    const app = harness()
    try {
      vi.advanceTimersByTime(500)
      const controller = new Controller()
      const registry = new Registry()
      const originalCreate = Controller.prototype.create
      const originalRegistryCreate = Registry.prototype.create
      // The controller can arrive first; the session create patch must still
      // wait for the workspace registry it resolves placeholder workspaces through.
      app.services.set('sessionController', controller)
      vi.advanceTimersByTime(500)
      expect(Controller.prototype.create).toBe(originalCreate)
      app.services.set('workspaceRegistry', registry)
      vi.advanceTimersByTime(500)
      expect(Controller.prototype.create).not.toBe(originalCreate)
      expect(Registry.prototype.create).not.toBe(originalRegistryCreate)
    } finally {
      app.dispose()
      vi.useRealTimers()
    }
  })
})
