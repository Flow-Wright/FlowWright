import type { QueryClient } from "@tanstack/react-query";
import { apiErrorMessage } from "../api";
import { queryKeys } from "./keys";

const ACTIVE_RUN_STATUSES = new Set(["queued", "running"]);
export const runIsActive = (run: { status?: string } | null | undefined): boolean => ACTIVE_RUN_STATUSES.has(run?.status ?? "");

export function invalidateAudit(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: queryKeys.audit });
}

export function invalidateProject(queryClient: QueryClient, projectId: string): void {
  void queryClient.invalidateQueries({ queryKey: queryKeys.project(projectId) });
  void queryClient.invalidateQueries({ queryKey: queryKeys.projects });
}

export function invalidateRuns(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: queryKeys.runs });
  void queryClient.invalidateQueries({ queryKey: queryKeys.queue });
}

export function actionErrorMessage(action: string, error: unknown): string {
  return `${action}: ${apiErrorMessage(error)}`;
}
