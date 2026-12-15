import type { Drawing } from "foreman/pipeline";
import type { Policy } from "foreman/policy";

declare module "vitest/browser" {
  interface BrowserCommands {
    startUiServer: (origin: string, port?: number, terminal?: string) => Promise<number>;
    stopUiServer: () => Promise<void>;
    startPluginHost: (origin: string) => Promise<number>;
    stopPluginHost: () => Promise<void>;
    startTerminal: (command: string) => Promise<string>;
    stopTerminal: (address: string) => Promise<void>;
    savedPipeline: (project: string) => Promise<Drawing | null>;
    draftPipeline: (project: string) => Promise<Drawing | null>;
    resetPipelines: () => Promise<void>;
    storedPolicy: () => Promise<Policy>;
    removeDraftBlock: (project: string, block: string) => Promise<void>;
  }
}

export {};
