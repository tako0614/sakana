// The agent's investigation budget starts after admission. Waiting never counts as a vote.
export class GovernanceBusy extends Error {
  constructor() { super('Governance AI is busy; the durable workflow will retry.'); }
}

export class CallSlots {
  private used = 0;
  private readonly waiting = new Set<() => void>();

  constructor(private readonly capacity: number, private readonly waitMs = 90_000) {}

  async acquire(): Promise<void> {
    if (this.used < this.capacity) {
      this.used++;
      return;
    }
    if (this.waiting.size >= this.capacity * 4) throw new GovernanceBusy();
    return new Promise<void>((resolve, reject) => {
      const admit = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => {
        if (this.waiting.delete(admit)) reject(new GovernanceBusy());
      }, this.waitMs);
      this.waiting.add(admit);
    });
  }

  release(): void {
    const next = this.waiting.values().next().value;
    if (next) {
      this.waiting.delete(next);
      next(); // Transfer the occupied slot before any new caller can acquire it.
    } else {
      this.used--;
    }
  }
}
