import { showToast } from '@/utils';

export function openSoftWallClerkAuth(
  preferSignUp: boolean,
  intent: 'workspace-save' | 'follow' | 'other' = preferSignUp ? 'follow' : 'other',
): Promise<void> {
  return import('@/services/clerk')
    .then((clerk) => {
      if (preferSignUp && typeof clerk.openSignUp === 'function') {
        return clerk.openSignUp(intent);
      }
      return clerk.openSignIn(intent);
    })
    .catch((err) => {
      console.warn('[soft-wall] failed to open Clerk auth modal', err);
      showToast('Could not open sign-in right now. Please try again.');
    });
}
