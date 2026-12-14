// Who may create a user while registration is closed.
//
// Upstream's bootstrap creates its users through Better Auth's own sign-up endpoint, and the
// user-create hook in auth.ts refuses every sign-up while DISABLE_SIGNUP is true. So the only
// way to bootstrap an admin on a fresh database was to start with registration OPEN and close it
// on a later restart, leaving a window in which anyone who could reach the port could register.
//
// Here bootstrap names the one email it is about to create, for the duration of that call only,
// and the hook lets exactly that email through. Nothing outside this process can add a name:
// the allowance is in-memory, and bootstrap runs before the server listens.

const allowed = new Set<string>();

/** Run `fn` with a sign-up for `email` permitted even though registration is closed. */
export async function withBootstrapSignup<T>(
  email: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = email.trim().toLowerCase();
  allowed.add(key);
  try {
    return await fn();
  } finally {
    allowed.delete(key);
  }
}

export interface SignupGateInput {
  email?: string | null;
  path?: string | null;
  signupDisabled: boolean;
  ssoSignupDisabled: boolean;
}

/**
 * Throws when this user creation is not allowed: an SSO/OAuth registration while SSO sign-up is
 * closed, or any other registration while sign-up is closed, unless bootstrap is creating that
 * exact email right now.
 */
export function checkSignupAllowed(input: SignupGateInput): void {
  const path = input.path ?? "";
  const isSso =
    path.includes("/callback/") ||
    path.includes("/oauth/") ||
    path.includes("/oidc/");
  if (isSso) {
    if (input.ssoSignupDisabled) {
      throw new Error(
        "New user registration via SSO/OAuth is currently disabled.",
      );
    }
    return;
  }
  if (!input.signupDisabled) return;
  const email = (input.email ?? "").trim().toLowerCase();
  if (email && allowed.has(email)) return;
  throw new Error("New user registration is currently disabled.");
}
