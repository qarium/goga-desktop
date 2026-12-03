import { hasAssistantSecret, maskAssistantSecrets } from "./env-secret-values";
import { assistantToolCallLimit } from "./work-budget";
import { verifiedReceipt } from "./turn-tool-activity";

const OMIT = "[redacted]";
const excerpt = 2048,
  total = 40_000;

/** Reuses only results actually returned by an authorized Desktop broker call
 * paired with THAT call's verified receipt. Never store tool arguments, an ACP
 * transcript, hidden reasoning, provider payloads or executable tool calls. */
export class AssistantTurnEvidence {
  private readonly rows: {
    receipt: string;
    excerpt: string;
    shortened: boolean;
  }[] = [];
  private used = 0;
  constructor(private readonly secrets: string[]) {}
  record(name: string, receipt: string | undefined, result: unknown) {
    if (
      !receipt ||
      !verifiedReceipt(receipt, name) ||
      this.rows.length >= assistantToolCallLimit
    )
      return;
    try {
      const text = (value: string) => {
        return maskAssistantSecrets(value, this.secrets);
      };
      const serialized = JSON.stringify(result, (_key, value: unknown) => {
        if (typeof value === "string") return text(value);
        if (
          value &&
          typeof value === "object" &&
          !Array.isArray(value) &&
          Object.keys(value).some((k) => hasAssistantSecret(k, this.secrets))
        )
          return OMIT;
        return value;
      });
      if (typeof serialized !== "string") return;
      const safeReceipt = text(receipt);
      if (safeReceipt !== receipt) return;
      const retained = serialized.slice(
        0,
        Math.min(excerpt, Math.max(0, total - this.used)),
      );
      this.rows.push({
        receipt,
        excerpt: retained,
        shortened: retained.length !== serialized.length,
      });
      this.used += retained.length;
    } catch {
      /* The evidence recorder cannot fail the tool it observes. */
    }
  }
  snapshot() {
    if (!this.rows.length) return;
    // Count encoded bytes (not UTF-16 units) including JSON escaping. The
    // omitted count avoids implying that a truncated checkpoint was complete.
    const results: typeof this.rows = [];
    let bytes = 64;
    for (const row of this.rows) {
      bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
      if (bytes > 64 * 1024) break;
      results.push(row);
    }
    return JSON.stringify({
      results,
      omitted: this.rows.length - results.length,
    });
  }
}
