// Only Desktop-authored, localized diagnostics go into this error. Never pass
// raw provider messages, response bodies or third-party exception text.
export class AssistantInferenceError extends Error {
  constructor(
    message: string,
    readonly allowFinish = true,
    readonly model?: string,
  ) {
    super(message);
  }
}


// A host-authored preflight failure, emitted before sending an inference
// request or starting an agent with tool access. Never infer this from text.
export class AssistantRequestNotSentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssistantRequestNotSentError";
  }
}
