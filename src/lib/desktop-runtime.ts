import { hasKey, rememberOptions, SAVED_KEY, setBusy } from './desktop';
import { useMetaForgeStore } from './store';
import { useUpdates } from './updates';

/** Keeps the desktop app informed about what this window shows. Runs once the saved settings are loaded. */
export function startDesktop(): () => void {
  void hasKey().then((saved) => { if (saved) useMetaForgeStore.setState({ geminiApiKey: SAVED_KEY }); });
  void useUpdates.getState().start().catch(() => { /* A failed search for updates is no reason to interrupt anyone. */ });

  let knownOptions = '', knownBusy = false;
  const sync = () => {
    const { aiCleanLevel: level, aiKeepAttribution: keepAttribution, zipBehaviour, files, isProcessing } = useMetaForgeStore.getState();
    const options = { level, keepAttribution, ...zipBehaviour }, text = JSON.stringify(options), busy = files.length > 0 || isProcessing;
    if (text !== knownOptions) { knownOptions = text; void rememberOptions(options); }
    if (busy !== knownBusy) { knownBusy = busy; void setBusy(busy); }
  };
  sync();
  const stop = useMetaForgeStore.subscribe(sync);

  // The menu of a browser (back, reload, save page) has no use here. Text and pictures keep theirs, for copying.
  const onMenu = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target?.closest('input, textarea, img, a') && !window.getSelection()?.toString()) event.preventDefault();
  };
  document.addEventListener('contextmenu', onMenu);
  return () => { stop(); document.removeEventListener('contextmenu', onMenu); };
}
