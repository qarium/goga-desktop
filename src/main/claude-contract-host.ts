/** A Node-loadable view of production composition for the packaged Claude
 * contract. Keep Electron IPC, renderer and application startup out of it. */
export { createDesktopAssistant } from "./assistant-composition";
export { createPrivateClaudeInstaller } from "../host/assistant/private-claude";
export { DesktopStateStore } from "../host/desktop-state";
export { HostService } from "../host/service";

export { AssistantSkillLibrary } from "../host/assistant/skill-library";
