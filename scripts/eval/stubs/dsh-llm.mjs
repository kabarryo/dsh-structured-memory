/**
 * Minimal stand-in for @deepseek-ai/dsh-llm. The deterministic harness never
 * calls createModelClient (the real-model transport talks HTTP directly), so
 * this only needs the exports src/dream/runner.js and src/plugin.js import.
 */
export const createUserMessage = (value) => value

export class BlockAssembler {
  constructor() {
    this.usage = null
    this.finish = null
  }

  blocks() {
    return []
  }
}

export class HarnessError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'HarnessError'
    this.code = code
  }
}
