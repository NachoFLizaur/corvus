/**
 * Agents whose packaged capability policies are enforced by `v2/enforce-protected.ts`.
 * Its context hook restores absent prompts but does not prevent extra instructions.
 * Other fields, including model, remain user-configurable.
 */
export const PROTECTED_AGENTS = [
  "pr-context-gatherer",
  "pr-code-reviewer",
  "security-reviewer",
  "pr-light-reviewer",
  "pr-comment-writer",
] as const
