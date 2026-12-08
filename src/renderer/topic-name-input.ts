import { normalizeTopicNameInput } from "../shared/topic-name";

export function applyTopicNameInput(
  input: HTMLInputElement,
  update: (value: string) => void,
) {
  const value = normalizeTopicNameInput(input.value);
  if (value !== input.value) {
    // The browser already applied the keystroke/paste. Replacing its value
    // normally moves the caret to the end; our substitution is one-to-one.
    const start = input.selectionStart,
      end = input.selectionEnd,
      direction = input.selectionDirection;
    input.value = value;
    if (start !== null && end !== null)
      input.setSelectionRange(start, end, direction ?? "none");
  }
  update(value);
}
