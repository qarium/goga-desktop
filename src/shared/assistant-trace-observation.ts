// A renderer may describe only a displayed transition. This is never execution evidence.
import {z} from "zod";
export const assistantTraceObservationSchema=z.strictObject({
  chatId:z.string().uuid(),generation:z.number().int().nonnegative(),messageIndex:z.number().int().nonnegative(),
  ordinal:z.number().int().positive(),activityId:z.number().int().nonnegative().optional(),
  jobId:z.string().uuid().optional(),state:z.enum(["unknown","completed","failed","cancelled","running"]),
  reason:z.enum(["missing_task","persisted","visible_again"]),
});
export type AssistantTraceObservation=z.infer<typeof assistantTraceObservationSchema>;
