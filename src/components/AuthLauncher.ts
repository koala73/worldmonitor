import { openSignIn, openSignUp } from '@/services/clerk';

/**
 * Minimal auth launcher -- wraps Clerk.openSignIn() / openSignUp().
 * Replaces the custom OTP modal. Clerk handles all UI.
 */
export class AuthLauncher {
  public open(): Promise<void> {
    return openSignIn();
  }

  public openSignUp(): Promise<void> {
    return openSignUp();
  }

  public close(): void {
    // Clerk manages its own modal lifecycle
  }

  public destroy(): void {
    // Nothing to clean up -- Clerk manages its own resources
  }
}
