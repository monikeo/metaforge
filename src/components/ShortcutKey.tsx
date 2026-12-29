'use client';

import { useSyncExternalStore } from 'react';

const isApple = () => /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
const subscribe = () => () => {};

/** "⌘K" on Apple devices and "Ctrl K" everywhere else. Both key combinations work on every platform. */
export function useShortcutLabel(letter: string): string {
  return useSyncExternalStore(subscribe, isApple, () => false) ? `⌘${letter}` : `Ctrl ${letter}`;
}
export default function ShortcutKey({ letter }: { letter: string }) {
  return <>{useShortcutLabel(letter)}</>;
}
