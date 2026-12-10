import { createHash } from "node:crypto";
/** A delivery latch for one running native prompt. It never starts a prompt or
 * retries a write: only the harness knows if it can still accept user input. */
type Outcome = "accepted" | "idle";
type Dispatch<T> = (id: string, input: T) => Promise<Outcome>;
export class LiveFollowUps<T> {
  private provide!: (fn: Dispatch<T> | undefined) => void;
  private readonly ready = new Promise<Dispatch<T> | undefined>(r => { this.provide = r; });
  private closed = false;
  private readonly attempts = new Map<string, {signature:string; attempt:Promise<Outcome>}>();
  private tail: Promise<void> = Promise.resolve();
  bind(send: Dispatch<T>) { if (!this.closed) this.provide(send); }
  submit(id: string, input: T): Promise<Outcome> {
    const existing = this.attempts.get(id);
    const signature = createHash("sha256").update(JSON.stringify(input)).digest("hex");
    if (existing) return existing.signature === signature ? existing.attempt :
      Promise.reject(new Error("Follow-up identity changed"));
    if (this.closed) return Promise.resolve("idle");
    const attempt = this.tail.then(async (): Promise<Outcome> => {
      const send = await this.ready;
      return !send || this.closed ? "idle" : send(id,input);
    });
    this.attempts.set(id, {signature, attempt});
    this.tail = attempt.then(()=>{},()=>{});
    return attempt;
  }
  finish(): Promise<void> {
    this.closed = true;
    this.provide(undefined);
    return this.tail;
  }
}
