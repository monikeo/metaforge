import { create } from 'zustand';
import { checkForUpdates, installUpdate, setAutomaticUpdates, updateStatus, type UpdateStatus } from './desktop';

interface UpdatesState {
  /** Unknown until the app has answered, and always in the web version. */
  status: UpdateStatus | null;
  step: 'checking' | 'installing' | null;
  /** How much of the installer is downloaded, in percent, once its size is known. */
  progress: number | null;
  /** What came out of the last check or installation. */
  message: string;
  failed: boolean;
  isDialogOpen: boolean;
  /** The notice was closed. It comes back at the next start. */
  isPutOff: boolean;
  start: () => Promise<void>;
  check: () => Promise<void>;
  install: () => Promise<void>;
  setAutomatic: (automatic: boolean) => Promise<void>;
  openDialog: () => void;
  closeDialog: () => void;
  putOff: () => void;
}

/** New versions of the Windows app. The native side finds, downloads, checks and installs them; this only shows how it goes. */
export const useUpdates = create<UpdatesState>()((set, get) => {
  const perform = async (step: 'checking' | 'installing', task: () => Promise<string>) => {
    if (get().step) return;
    set({ step, progress: null, message: '', failed: false });
    try { set({ message: await task() }); }
    catch (error) { set({ message: error instanceof Error ? error.message : 'This did not work. Try again.', failed: true }); }
    finally { set({ step: null, progress: null }); }
  };
  return {
    status: null, step: null, progress: null, message: '', failed: false, isDialogOpen: false, isPutOff: false,
    start: async () => {
      set({ status: await updateStatus() });
      // Only asks GitHub when a day has passed and the user allows it. Nobody waits for this, so problems stay quiet.
      set({ status: await checkForUpdates(false) });
    },
    check: () => perform('checking', async () => {
      const status = await checkForUpdates(true);
      set({ status });
      return status.found ? '' : 'You have the newest version.';
    }),
    install: () => perform('installing', async () => {
      await installUpdate(({ done, total }) => set({ progress: total ? Math.min(100, Math.floor((done / total) * 100)) : null }));
      // The app ends during an installation. It only comes back here when the user wanted to keep it open.
      return 'The update is downloaded and ready. Install it when it suits you.';
    }),
    setAutomatic: async (automatic) => {
      const change = (value: boolean) => set(({ status }) => ({ status: status && { ...status, automatic: value } }));
      change(automatic);
      try { await setAutomaticUpdates(automatic); }
      catch (error) { change(!automatic); set({ message: error instanceof Error ? error.message : 'This setting could not be saved.', failed: true }); }
    },
    openDialog: () => set(({ step }) => step ? { isDialogOpen: true } : { isDialogOpen: true, message: '', failed: false }),
    closeDialog: () => set({ isDialogOpen: false }),
    putOff: () => set({ isPutOff: true })
  };
});
