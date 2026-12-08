import { X } from "lucide-react";
import { t } from "../shared/i18n";
import { HintButton } from "./ActionHint";

export function CloseDocumentButton({ path, onClose, disabled }: {
  path: string;
  onClose: () => void;
  disabled?: boolean;
}) {
  return (
    <HintButton
      type="button"
      className="document-heading-icon document-close-icon"
      aria-label={t("git.closeFile", { path })}
      hint={t("git.closeFile3")}
      disabled={disabled}
      onClick={onClose}
    >
      <X size={16} aria-hidden />
    </HintButton>
  );
}
