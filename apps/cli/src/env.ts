/** Detect the CI provider from environment, to auto-select a reporter. */
export type Provider = "github" | "gitlab" | "ci" | "local";

export function detectProvider(env: Record<string, string | undefined>): Provider {
  if (env.GITHUB_ACTIONS === "true") return "github";
  if (env.GITLAB_CI === "true") return "gitlab";
  if (env.CI === "true" || env.CI === "1") return "ci";
  return "local";
}
