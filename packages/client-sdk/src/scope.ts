export type ClientDisposer = () => void

export class ClientScope {
  private disposers: ClientDisposer[] = []
  private disposed = false

  get isDisposed(): boolean {
    return this.disposed
  }

  effect(disposer: ClientDisposer): ClientDisposer {
    if (this.disposed) {
      try {
        disposer()
      } catch {
        // Ignore cleanup errors
      }
      return () => {}
    }
    this.disposers.push(disposer)
    return () => {
      const idx = this.disposers.indexOf(disposer)
      if (idx !== -1) {
        this.disposers.splice(idx, 1)
        disposer()
      }
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const list = this.disposers.splice(0).reverse()
    for (const fn of list) {
      try {
        fn()
      } catch (err) {
        console.error('[workbench/client-sdk] Error during ClientScope dispose:', err)
      }
    }
  }
}
