'use client';

import { useEffect, useRef } from 'react';
import { Image as ImageIcon } from 'lucide-react';
import { useMetaForgeStore } from '@/lib/store';
import type { MetaFile } from '@/lib/types';

const visible = new WeakMap<Element, () => void>();
let observer: IntersectionObserver | null = null;
/** Calls back once, when the element is about to scroll into view. One observer serves every row. */
function whenVisible(element: Element, callback: () => void): () => void {
  if (typeof IntersectionObserver === 'undefined') { callback(); return () => {}; }
  observer ??= new IntersectionObserver((entries) => {
    for (const entry of entries) if (entry.isIntersecting) { observer?.unobserve(entry.target); visible.get(entry.target)?.(); }
  }, { rootMargin: '300px' });
  visible.set(element, callback);
  observer.observe(element);
  return () => { observer?.unobserve(element); visible.delete(element); };
}

/** The 48 px picture in lists. A small version is made when a row is first seen, so a long queue does not decode every photo. */
export default function Thumbnail({ file }: { file: Pick<MetaFile, 'id' | 'gridUrl' | 'thumbnailUrl'> }) {
  const placeholder = useRef<HTMLSpanElement>(null), { id, gridUrl, thumbnailUrl } = file;
  useEffect(() => {
    if (gridUrl !== undefined || !placeholder.current) return;
    return whenVisible(placeholder.current, () => { void useMetaForgeStore.getState().loadThumbnail(id); });
  }, [id, gridUrl]);
  if (gridUrl === undefined) return <span ref={placeholder} className="w-full h-full flex items-center justify-center text-neutral-700"><ImageIcon className="w-4 h-4" aria-hidden="true" /></span>;
  // The name is always next to the picture, so repeating it here would only be read twice.
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={gridUrl ?? thumbnailUrl} alt="" loading="lazy" decoding="async" className="w-full h-full object-cover" />;
}
