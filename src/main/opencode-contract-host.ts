/** Node-loadable production composition from the packaged ASAR; no IPC
 * registration, runtime toggles, synthetic provider, or application startup. */
export { bundledOpenCodeSDK } from "./opencode-bundled-runtime";
export { mountDesktopOpenCode, mountOpenCodeChatGPT } from "./opencode-chatgpt";
export { createOpenCodeVault, openCodeStorageKey } from "../host/assistant/opencode-vault";
export { openCodeChatGPTPrincipal, openCodePrincipal } from "../host/assistant/opencode-reply-routing";
export { openCodeSDKPin } from "../host/assistant/opencode-sdk-launcher";
