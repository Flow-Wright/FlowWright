import { createContext, useContext, useEffect, type ReactNode } from "react";
import { useParams } from "react-router-dom";
import type { WorkspaceWithRoleDto } from "@flowwright/api-contract";
import { useMeQuery, useWorkspacesQuery } from "./query";
import { rememberWorkspaceSlug } from "./workspace";
import { StateView } from "../ui/StateView";

const WorkspaceContext = createContext<WorkspaceWithRoleDto | null>(null);

export function WorkspaceProvider({ children }: { children: ReactNode }): JSX.Element {
  const { workspaceSlug } = useParams();
  const query = useWorkspacesQuery();
  const principalId = useMeQuery().data?.id;
  const workspace = query.data?.find((w) => w.slug === workspaceSlug) ?? null;
  useEffect(() => { if (workspace) rememberWorkspaceSlug(workspace.slug, principalId); }, [workspace?.slug, principalId]);
  // Fallback states render into the grid's detail area so the shell layout holds
  // even before a workspace (and its sidebar) resolves.
  if (query.isLoading) return <main className="detail full"><StateView state={{ kind: "loading", message: "Loading workspace…" }} /></main>;
  if (query.isError) return <main className="detail full"><StateView state={{ kind: "error", message: "Could not load workspace." }} /></main>;
  if (!workspace) return <main className="detail full"><StateView state={{ kind: "notfound", message: "Workspace not found — or you don't have access." }} /></main>;
  return <WorkspaceContext.Provider value={workspace}>{children}</WorkspaceContext.Provider>;
}

/** The surrounding workspace, or null when rendered outside a workspace shell. */
export function useOptionalWorkspace(): WorkspaceWithRoleDto | null {
  return useContext(WorkspaceContext);
}

export function useWorkspaceContext(): WorkspaceWithRoleDto {
  const value = useContext(WorkspaceContext);
  if (value === null) throw new Error("useWorkspaceContext must be used inside WorkspaceProvider");
  return value;
}
