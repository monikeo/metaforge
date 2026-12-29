'use client';

import { useEffect, useLayoutEffect } from 'react';
import { syncWorkspaceFromLocation } from '@/components/WorkspaceNavigation';
import { warmUpEngine } from '@/lib/image-engine';
import { useMetaForgeStore } from '@/lib/store';

const isDesktop = process.env.NEXT_PUBLIC_DESKTOP === '1';

export default function ClientRuntime() {
  // Pages are prebuilt and always start with the Studio, so a direct link switches to its workspace before anything else runs.
  useLayoutEffect(syncWorkspaceFromLocation, []);
  useEffect(() => {
    let stopDesktop: (() => void) | undefined, left = false;
    void Promise.resolve(useMetaForgeStore.persist.rehydrate()).then(async () => {
      if (!isDesktop) return;
      const { startDesktop } = await import('@/lib/desktop-runtime');
      if (!left) stopDesktop = startDesktop();
    });
    const handleRejection = (event: PromiseRejectionEvent) => {
      event.preventDefault();
      useMetaForgeStore.getState().addToast({ type: 'error', title: 'Action Could Not Finish', description: event.reason instanceof Error ? event.reason.message : 'Try the action again. Your original files are unchanged.' });
    };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      // Images live only in memory, and a running job (such as a ZIP being cleaned) would be lost.
      const { files, isProcessing } = useMetaForgeStore.getState();
      if (files.length || isProcessing) event.preventDefault();
    };
    window.addEventListener('unhandledrejection', handleRejection);
    window.addEventListener('beforeunload', beforeUnload);
    // Once the page has settled, so the first import does not wait for the worker to load.
    const warmUp = setTimeout(warmUpEngine, 2500);
    return () => { left = true; stopDesktop?.(); clearTimeout(warmUp); window.removeEventListener('unhandledrejection', handleRejection); window.removeEventListener('beforeunload', beforeUnload); };
  }, []);
  return null;
}
