/// <reference types="vite/client" />

declare const __HEROUI_PRO_ENABLED__: boolean;

declare module "#ui-kit" {
  export {
    UI_KIT_SOURCE,
    MessageCard,
    ToolStepCard,
    ApprovalPromptCard,
  } from "./ui/oss-kit.tsx";
}
