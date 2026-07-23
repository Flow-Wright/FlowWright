import { join } from "node:path";

/**
 * On first boot the server writes the bootstrap admin's temporary password to this
 * file (mode 0600) under the data dir, so an operator can `cat` it instead of
 * scraping the logs. The onboarding endpoint deletes it once setup completes.
 */
export const INITIAL_ADMIN_PASSWORD_FILE = "initial-admin-password";

export function initialAdminPasswordPath(dataDir: string): string {
  return join(dataDir, INITIAL_ADMIN_PASSWORD_FILE);
}
