// Bootstrap writes the registration switches (DISABLE_SIGNUP, DISABLE_SSO_SIGNUP) to the config
// table on every start, and the sign-up hook reads them from there. If the write fails, the table
// keeps its previous value, which on a fresh database or after a misconfiguration can be "open".
// So when bootstrap wants a registration path closed and cannot record that, startup stops rather
// than serve with registration open. A failed write that would have opened a path only warns: the
// stored value stays as restrictive as it was.
import { ConfigKeyEnum } from "@repo/zod-types";

export class RegistrationControlError extends Error {
  constructor(setting: string, cause: unknown) {
    super(
      `Could not record ${setting}=true; refusing to start with registration possibly open`,
    );
    this.name = "RegistrationControlError";
    this.cause = cause;
  }
}

export interface RegistrationControls {
  disableUiRegistration: boolean;
  disableSsoRegistration: boolean;
}

export type ConfigWriter = (
  key: string,
  value: string,
  description?: string,
) => Promise<void>;

export async function applyRegistrationControls(
  controls: RegistrationControls,
  write: ConfigWriter,
  warn: (message: string, err: unknown) => void = console.warn,
): Promise<void> {
  const settings: [string, boolean, string][] = [
    [
      ConfigKeyEnum.enum.DISABLE_SIGNUP,
      controls.disableUiRegistration,
      "Whether new user signup is disabled",
    ],
    [
      ConfigKeyEnum.enum.DISABLE_SSO_SIGNUP,
      controls.disableSsoRegistration,
      "Whether new user signup via SSO/OAuth is disabled",
    ],
  ];
  for (const [key, disabled, description] of settings) {
    try {
      await write(key, disabled.toString(), description);
    } catch (err) {
      if (disabled) {
        throw new RegistrationControlError(key, err);
      }
      warn(`⚠️ Failed to set ${key}=false:`, err);
    }
  }
}

/** Whether a bootstrap error must stop startup even without BOOTSTRAP_FAIL_HARD. */
export function isFatalBootstrapError(err: unknown): boolean {
  return err instanceof RegistrationControlError;
}
