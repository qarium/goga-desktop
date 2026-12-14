import { AssistantMarkdown } from "../assistant/AssistantMarkdown";
import "./ProcessPromptValue.css";

/** The safe renderer shows the source until formatting is ready. A field uses
 * panel typography, not the spacing and heading sizes of a conversation. */
export function ProcessPromptValue({ text }: { text: string }) {
  return (
    <div className="ps-prompt-value">
      <AssistantMarkdown text={text} />
    </div>
  );
}
