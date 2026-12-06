import { randomUUID } from 'node:crypto'
import type { PromptAnswer, PromptRequest } from '@shared/ipc'

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never

/** Sends prompts to the renderer and resolves them when the user answers. */
export class PromptBroker {
  private pending = new Map<string, (a: PromptAnswer) => void>()

  constructor(private readonly emit: (req: PromptRequest) => void) {}

  ask = (req: DistributiveOmit<PromptRequest, 'id'>): Promise<PromptAnswer> => {
    const id = randomUUID()
    return new Promise((resolve) => {
      this.pending.set(id, resolve)
      this.emit({ ...req, id } as PromptRequest)
    })
  }

  respond(id: string, answer: PromptAnswer): void {
    const resolve = this.pending.get(id)
    if (!resolve) return
    this.pending.delete(id)
    resolve(answer)
  }

  /** Cancel everything (e.g. window closed). */
  cancelAll(): void {
    for (const [id, resolve] of this.pending) {
      this.pending.delete(id)
      resolve(null)
    }
  }
}
