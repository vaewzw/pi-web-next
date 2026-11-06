import { randomUUID } from 'node:crypto';

export interface Cursor { epoch: string; sequence: number }
export interface JournalEvent<T> { sequence: number; event: T }
export type CatchUp<S, T> =
  | { type: 'snapshot'; cursor: Cursor; state: S }
  | { type: 'replay'; cursor: Cursor; events: JournalEvent<T>[] };

/** Shared replay budget. Eviction removes replay ONLY, never authoritative
 * state. Journal-level LRU keeps maintenance O(number of live sessions). */
export class ReplayBudget {
  private owners = new Map<object, { bytes: number; evict: () => void }>();
  private bytes = 0;
  constructor(readonly maxBytes: number) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error('Replay budget must be a non-negative integer.');
  }
  update(owner: object, bytes: number, evict: () => void) {
    this.release(owner);
    if (bytes) { this.owners.set(owner, { bytes, evict }); this.bytes += bytes; }
    while (this.bytes > this.maxBytes) {
      const [key, entry] = this.owners.entries().next().value!;
      this.release(key); entry.evict();
    }
  }
  release(owner: object) { this.bytes -= this.owners.get(owner)?.bytes ?? 0; this.owners.delete(owner); }
  clear() { const entries = [...this.owners.values()]; this.owners.clear(); this.bytes = 0; for (const entry of entries) entry.evict(); }
  stats() { return { journals: this.owners.size, estimatedBytes: this.bytes, maxBytes: this.maxBytes }; }
}

/** State and cursor capture is synchronous: an event is in the snapshot OR
 * follows it, never lost between an HTTP read and a live subscription. */
export class EventJournal<S, T> {
  private readonly epoch = randomUUID();
  private sequence = 0;
  private entries: ({ frame: JournalEvent<T>; bytes: number } | undefined)[] = [];
  private head = 0;
  private bytes = 0;
  private state: S;

  constructor(initialState: S, private readonly reduce: (state: S, event: T) => S,
    private readonly limits = { events: 2048, bytes: 8 * 1024 * 1024 }, private readonly budget?: ReplayBudget) {
    if (!Number.isSafeInteger(limits.events) || limits.events < 1 || !Number.isSafeInteger(limits.bytes) || limits.bytes < 1) throw new Error('Journal limits must be positive integers.');
    this.state = structuredClone(initialState);
  }

  append(event: T): JournalEvent<T> {
    const copy = structuredClone(event);
    const next = this.reduce(this.state, copy);
    const frame = { sequence: this.sequence + 1, event: copy };
    // Conservative UTF-16 text + per-entry allowance, not a hard RSS bound.
    const bytes = JSON.stringify(frame).length * 2 + 128;
    this.state = next; this.sequence = frame.sequence;
    this.entries.push({ frame, bytes }); this.bytes += bytes;
    while (this.entries.length - this.head > this.limits.events || this.bytes > this.limits.bytes) {
      this.bytes -= this.entries[this.head]!.bytes;
      this.entries[this.head++] = undefined; // Release payload immediately, no shift().
    }
    if (this.head >= 1024 && this.head * 2 >= this.entries.length) { this.entries = this.entries.slice(this.head); this.head = 0; }
    this.budget?.update(this, this.bytes, () => this.clearReplay());
    return structuredClone(frame);
  }

  /** Replay eviction does not advance the cursor. Older cursors naturally fall
   * back to state; a cursor at the current head still receives an empty replay. */
  clearReplay(): void { this.entries = []; this.head = 0; this.bytes = 0; this.budget?.release(this); }

  replaceState(state: S): void {
    this.state = structuredClone(state);
    this.sequence += 1; // Native baseline change invalidates even a head cursor.
    this.clearReplay();
  }

  snapshot(select?: (state: S) => S): CatchUp<S, T> & { type: 'snapshot' } {
    return { type: 'snapshot', cursor: this.cursor(), state: structuredClone(select ? select(this.state) : this.state) };
  }

  catchUp(cursor?: Cursor, select?: (state: S) => S): CatchUp<S, T> {
    const earliest = this.entries[this.head]?.frame.sequence ?? this.sequence + 1;
    if (!cursor || cursor.epoch !== this.epoch || !Number.isSafeInteger(cursor.sequence)
      || cursor.sequence < earliest - 1 || cursor.sequence > this.sequence || cursor.sequence < 0) return this.snapshot(select);
    const events: JournalEvent<T>[] = [];
    for (let index = this.head; index < this.entries.length; index++) {
      const frame = this.entries[index]!.frame;
      if (frame.sequence > cursor.sequence) events.push(frame);
    }
    return { type: 'replay', cursor: this.cursor(), events: structuredClone(events) };
  }
  private cursor(): Cursor { return { epoch: this.epoch, sequence: this.sequence }; }
}
