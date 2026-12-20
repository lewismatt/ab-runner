/**
 * Runs at once (DESIGN §14.9, default 2): a fixed number of slots and a
 * first-come queue of accepted requests waiting for one. Pure bookkeeping.
 *
 * An endpoint with slots of its own (AB-158) is a lane: its runs count against
 * the lane's capacity and not the machine's, and a request waiting for a full
 * lane doesn't hold up the requests behind it for other lanes.
 */
export class Slots<T> {
  /** Each running id, with its lane when it has one of its own. */
  private readonly running = new Map<string, string | undefined>()
  private readonly queue: { id: string; item: T }[] = []
  private lanes = new Map<string, number>()

  constructor(
    private capacity: number,
    /** The lane an item runs in, or undefined for the machine's own slots. */
    private readonly laneOf: (item: T) => string | undefined = () => undefined
  ) {
    if (!Number.isInteger(capacity) || capacity < 1)
      throw new RangeError(
        `slots must be a whole number of at least 1, not ${capacity}`
      )
  }

  /** Free slots of the machine's own (not counting lanes). */
  get free(): number {
    return Math.max(0, this.capacity - this.usedIn(undefined))
  }

  get size(): number {
    return this.capacity
  }

  /** Changes the number of slots; runs already going keep theirs. */
  resize(capacity: number): void {
    if (Number.isInteger(capacity) && capacity >= 1) this.capacity = capacity
  }

  /** Sets the lanes with slots of their own: lane name to its capacity. */
  setLanes(lanes: Readonly<Record<string, number>>): void {
    this.lanes = new Map(
      Object.entries(lanes).filter(([, n]) => Number.isInteger(n) && n >= 1)
    )
  }

  /** Free slots in a lane (its own, or the machine's when it has none of its own). */
  freeIn(lane: string | undefined): number {
    const own = lane === undefined ? undefined : this.lanes.get(lane)
    if (own === undefined) return this.free
    return Math.max(0, own - this.usedIn(lane))
  }

  /** Free slots in each lane of its own. */
  laneFree(): Record<string, number> {
    return Object.fromEntries(
      [...this.lanes.keys()].map((lane) => [lane, this.freeIn(lane)])
    )
  }

  private ownLane(item: T): string | undefined {
    const lane = this.laneOf(item)
    return lane !== undefined && this.lanes.has(lane) ? lane : undefined
  }

  private usedIn(lane: string | undefined): number {
    let n = 0
    for (const l of this.running.values()) if (l === lane) n++
    return n
  }

  /** Is `id` running or waiting? */
  has(id: string): boolean {
    return this.running.has(id) || this.queue.some((q) => q.id === id)
  }

  /** Waiting requests, in order. */
  waiting(): string[] {
    return this.queue.map((q) => q.id)
  }

  /** Adds a request to the queue; false when it's already running or waiting. */
  enqueue(id: string, item: T): boolean {
    if (this.has(id)) return false
    this.queue.push({ id, item })
    return true
  }

  /** Drops a waiting request (cancelled, or no longer requested). */
  drop(id: string): boolean {
    const i = this.queue.findIndex((q) => q.id === id)
    if (i === -1) return false
    this.queue.splice(i, 1)
    return true
  }

  /** Takes the first waiting request whose lane has a free slot, or null. */
  next(): { id: string; item: T } | null {
    const i = this.queue.findIndex((q) => this.freeIn(this.ownLane(q.item)) > 0)
    if (i === -1) return null
    const [entry] = this.queue.splice(i, 1)
    this.running.set(entry.id, this.ownLane(entry.item))
    return entry
  }

  /** Frees the slot `id` held. */
  finish(id: string): void {
    this.running.delete(id)
  }
}
