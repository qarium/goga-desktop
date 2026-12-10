/** Presentation only. Keep format characters visible in a review, and make
 * a literal escape distinguishable. Never pass the rendered text to a tool. */
export function escapePatchText(text: string): string {
  return text.replace(/(\\+)(?=u\{|[\p{Cf}\p{Zl}\p{Zp}])|[\p{Cf}\p{Zl}\p{Zp}]/gu,
    (value:string, slashes:string|undefined) => slashes ? slashes+slashes :
      "\\u{" + value.codePointAt(0)!.toString(16).toUpperCase() + "}");
}
