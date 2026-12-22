/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import type { AuraApiClient } from './api/client';
import { getLiveAuraApiClient, loadAuraApiClient } from './api/clientFactory';
import { WorkspacePage } from './pages/WorkspacePage';

export default function App() {
  const [client, setClient] = useState<AuraApiClient | null>(() => getLiveAuraApiClient());

  useEffect(() => {
    if (client) return;
    let active = true;
    void loadAuraApiClient().then((loaded) => {
      if (active) setClient(loaded);
    });
    return () => {
      active = false;
    };
  }, [client]);

  if (!client) {
    return (
      <div className="h-dvh flex items-center justify-center bg-[#F3F2EE] dark:bg-black text-xs text-[#71717A] dark:text-[#9CA3AF]">
        Loading AURA…
      </div>
    );
  }

  return <WorkspacePage apiClient={client} />;
}
