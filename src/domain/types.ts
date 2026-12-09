export interface Clock {
  now(): number;
}

export const systemClock: Clock = {
  now: () => Date.now(),
};

export interface IdGenerator {
  next(prefix: string): string;
}

export function createDeterministicIdGenerator(seed = 1): IdGenerator {
  let counter = seed;
  return {
    next(prefix: string): string {
      const value = counter++;
      return `${prefix}_${String(value).padStart(6, "0")}`;
    },
  };
}

export function createRandomIdGenerator(): IdGenerator {
  return {
    next(prefix: string): string {
      const bytes = new Uint8Array(12);
      crypto.getRandomValues(bytes);
      const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
      return `${prefix}_${hex}`;
    },
  };
}

export function assertNever(value: never, context = "Unexpected discriminant"): never {
  throw new Error(`${context}: ${JSON.stringify(value)}`);
}

import type { ComputePreference } from "./compute.ts";

export type ThemeMode = "system" | "light" | "dark";
export type ReasoningEffort = "low" | "medium" | "high" | "xhigh";

export interface UserPreferences {
  theme: ThemeMode;
  defaultEffort: ReasoningEffort;
  inactivityTimeoutMs: number;
  maxConcurrentSandboxes: number;
  monthlyBudgetUsd: number;
  issueAutomationRepos: readonly string[];
  issueAutomationTrustedActors: readonly string[];
  computePreference: ComputePreference;
}

export interface UserProfile {
  readonly userId: string;
  readonly login: string;
  readonly name: string | null;
  readonly avatarUrl: string | null;
  readonly githubConnected: boolean;
  readonly githubLogin: string | null;
  readonly preferences: UserPreferences;
}

export const DEFAULT_USER_PREFERENCES: UserPreferences = {
  theme: "system",
  defaultEffort: "medium",
  inactivityTimeoutMs: 10 * 60 * 1_000,
  maxConcurrentSandboxes: 2,
  monthlyBudgetUsd: 25,
  issueAutomationRepos: [],
  issueAutomationTrustedActors: [],
  computePreference: "automatic",
};
