// Whether an API key (by uuid) still exists and is active. Used by the revoked-key sweep
// (lib/session-owner.ts); kept apart so the routers' tests can replace it.
import { ApiKeysRepository } from "../db/repositories/api-keys.repo";

const apiKeys = new ApiKeysRepository();

export async function isApiKeyActive(uuid: string): Promise<boolean> {
  return apiKeys.isActive(uuid);
}
