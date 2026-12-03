export type AssistantQueuedMessage<T> = Readonly<{
  id: string;
  text: string;
  payload: T;
}>;

export type AssistantSendQueueSnapshot<T> = Readonly<{
  paused: boolean;
  items: readonly AssistantQueuedMessage<T>[];
}>;

const perChatLimit = 8;
const totalLimit = 48;
const empty: AssistantSendQueueSnapshot<never> = Object.freeze({
  paused: false,
  items: Object.freeze([]),
});

/** In-memory only. The caller owns the prepared payload and must not mutate it
 * after enqueueing. Queue containers and the message wrapper are snapshots. */
export class AssistantSendQueue<T> {
  private readonly chats = new Map<string, AssistantSendQueueSnapshot<T>>();
  private count = 0;

  constructor(private readonly onChange: () => void) {}

  get(key: string): AssistantSendQueueSnapshot<T> {
    return this.chats.get(key) ?? empty;
  }

  add(key: string, item: AssistantQueuedMessage<T>): boolean {
    const { paused, items } = this.get(key);
    if (
      items.length >= perChatLimit ||
      this.count >= totalLimit ||
      items.some(({ id }) => id === item.id)
    )
      return false;
    this.count++;
    this.set(key, paused, Object.freeze([...items, Object.freeze({ ...item })]));
    return true;
  }

  /** Return a turn confirmed not to be recorded, ahead of later messages.
   * The retained item counts toward admission, but this isn't a new send. */
  hold(key: string, item: AssistantQueuedMessage<T>): void {
    const { paused, items } = this.get(key);
    if (items.some(({ id }) => item.id === id)) {
      if (!paused) this.set(key, true, items);
      return;
    }
    this.count++;
    this.set(key, true, Object.freeze([Object.freeze({ ...item }), ...items]));
  }

  peek(key: string): AssistantQueuedMessage<T> | undefined {
    const { paused, items } = this.get(key);
    return paused ? undefined : items[0];
  }

  remove(key: string, id: string): boolean {
    const { paused, items } = this.get(key);
    const next = items.filter((item) => item.id !== id);
    if (next.length === items.length) return false;
    this.count--;
    this.set(key, paused, Object.freeze(next));
    return true;
  }

  pause(key: string): void {
    const { paused, items } = this.get(key);
    if (!paused) this.set(key, true, items);
  }

  resume(key: string): void {
    const { paused, items } = this.get(key);
    if (paused) this.set(key, false, items);
  }

  clear(key: string): void {
    const current = this.chats.get(key);
    if (!current) return;
    this.count -= current.items.length;
    this.set(key, false, empty.items);
  }

  /** Rebind undispatched work after an already verified, same-chat generation
   * change. Resuming in the new context always requires an explicit action. */
  movePaused(from: string, to: string): void {
    if (from === to || this.chats.has(to)) return;
    const previous = this.chats.get(from);
    if (!previous) return;
    this.chats.delete(from);
    if (previous.items.length) this.set(to, true, previous.items);
    else this.onChange();
  }

  private set(
    key: string,
    paused: boolean,
    items: readonly AssistantQueuedMessage<T>[],
  ): void {
    // An explicit pause survives an empty queue so Stop also holds messages
    // added just after the click. Resuming/clearing releases an empty entry.
    if (!paused && !items.length) this.chats.delete(key);
    else this.chats.set(key, Object.freeze({ paused, items }));
    this.onChange();
  }
}
