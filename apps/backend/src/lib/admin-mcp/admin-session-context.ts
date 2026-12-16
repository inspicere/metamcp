import { adminToolsDisabled } from "./admin-tools-switch";

export interface AdminToolsSessionContext {
  enabled: boolean;
  userId: string;
}

const adminContextByInternalSessionId = new Map<
  string,
  AdminToolsSessionContext
>();

export function setAdminToolsContext(
  internalSessionId: string,
  context: AdminToolsSessionContext,
): void {
  adminContextByInternalSessionId.set(internalSessionId, context);
}

export function getAdminToolsContext(
  internalSessionId: string,
): AdminToolsSessionContext | undefined {
  // tools/list and tools/call read the context here, so the deployment-wide switch also hides
  // a context recorded before it was set (a pooled server keeps its context).
  if (adminToolsDisabled()) return undefined;
  return adminContextByInternalSessionId.get(internalSessionId);
}

export function clearAdminToolsContext(internalSessionId: string): void {
  adminContextByInternalSessionId.delete(internalSessionId);
}
