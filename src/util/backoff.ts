/** Exponential backoff: each next() doubles the delay, capped at maxMs, until reset(). */
export class Backoff {
  private _delayMs: number;

  constructor(
    private readonly _initialMs: number,
    private readonly _maxMs: number,
  ) {
    this._delayMs = _initialMs;
  }

  /** Returns the current delay and doubles it for the next call. */
  next(): number {
    const delay = this._delayMs;
    this._delayMs = Math.min(this._delayMs * 2, this._maxMs);
    return delay;
  }

  reset(): void {
    this._delayMs = this._initialMs;
  }
}
