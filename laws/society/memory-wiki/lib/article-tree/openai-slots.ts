import { OpenAIResponsesError } from '../../../shared/ai/openai-responses.js';

/** Share the provider's backoff across all editor windows in this process. */
export class OpenAIArticleSlots {
  private active = 0;
  private limit: number;
  private successes = 0;
  private penalties = 0;
  private generation = 0;
  private retryAt = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly waiting: { ready: () => void; order: number }[] = [];

  constructor(private readonly maximum: number,
    private readonly onThrottle: (limit: number, retryAt: number) => void,
    initial = maximum) {
    this.limit = initial;
  }

  async run<T>(request: () => Promise<T>, order = -1): Promise<T> {
    await new Promise<void>(resolve => {
      this.waiting.push({ ready: resolve, order });
      // Give the earliest unpublished windows the next slots while keeping
      // every available slot busy. A later draft cannot publish ahead of them.
      this.waiting.sort((a, b) => a.order - b.order);
      this.dispatch();
    });
    const generation = this.generation;
    try {
      const result = await request();
      if (generation === this.generation && ++this.successes >= this.limit) {
        this.successes = 0;
        this.penalties = 0;
        this.limit = Math.min(this.maximum, this.limit + Math.max(1, Math.ceil(this.limit / 10)));
      }
      return result;
    } catch (error) {
      if (error instanceof OpenAIResponsesError && error.retryable &&
          (error.status === 429 || error.message === 'OpenAI transport failed')) {
        const now = Date.now();
        this.retryAt = Math.max(this.retryAt, now + error.retryAfterMs);
        if (generation === this.generation) {
          this.generation++;
          this.successes = 0;
          this.limit = Math.max(1, Math.floor(this.limit / 2));
          const backoff = Math.min(60_000, 2_000 * 2 ** this.penalties++);
          this.retryAt = Math.max(this.retryAt, now + backoff + Math.random() * 1_000);
          this.onThrottle(this.limit, this.retryAt);
        }
      }
      throw error;
    } finally {
      this.active--;
      this.dispatch();
    }
  }

  private dispatch(): void {
    if (this.timer) clearTimeout(this.timer);
    if (!this.waiting.length || this.active >= this.limit) return;
    const delay = this.retryAt - Date.now();
    if (delay > 0) {
      this.timer = setTimeout(() => this.dispatch(), Math.min(delay, 2_147_483_647));
      return;
    }
    while (this.waiting.length && this.active < this.limit) {
      this.active++;
      this.waiting.shift()!.ready();
    }
  }
}
