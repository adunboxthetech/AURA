import { createAuthClient } from '@neon/auth';
import { BetterAuthVanillaAdapter } from '@neon/auth/vanilla/adapters';
import type { NeonOAuthSdkClient } from './googleAuth';

export function createGoogleAuthClient(url: string): NeonOAuthSdkClient {
  // Only the still-active request may navigate, after validating Google's URL.
  return createAuthClient(url, {
    adapter: BetterAuthVanillaAdapter({ disableDefaultFetchPlugins: true }),
  });
}
