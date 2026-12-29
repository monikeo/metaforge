'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';

/** Rows are drawn this far above and below the visible part, so scrolling and the Tab key always find the next one. */
const MARGIN = 600;
/** Short lists are drawn whole, which also keeps the browser's own page search complete. */
const DRAW_ALL = 60;

interface Props<T> {
  items: readonly T[];
  /** Height in px of a row that has not been drawn yet. */
  estimate: number;
  gap?: number;
  label: string;
  children: (item: T) => ReactNode;
}

/** The last index whose start is at or before `position`. */
function indexAt(starts: Float64Array, position: number): number {
  let low = 0, high = starts.length - 2;
  while (low < high) { const middle = (low + high + 1) >> 1; if (starts[middle] <= position) low = middle; else high = middle - 1; }
  return Math.max(0, low);
}

/** A list that draws only the rows near the visible part, whatever ancestor scrolls it. Rows may have different heights. */
export default function VirtualList<T extends { id: string }>({ items, estimate, gap = 8, label, children }: Props<T>) {
  const list = useRef<HTMLUListElement>(null), watcher = useRef<{ add: (row: Element) => void; remove: (row: Element) => void } | null>(null);
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [range, setRange] = useState({ start: 0, end: DRAW_ALL });
  const [focusedId, setFocusedId] = useState<string | null>(null);

  const starts = useMemo(() => {
    const result = new Float64Array(items.length + 1);
    items.forEach((item, index) => { result[index + 1] = result[index] + (heights.get(item.id) ?? estimate) + gap; });
    return result;
  }, [items, heights, estimate, gap]);
  const latest = useRef({ starts, heights, estimate });
  useEffect(() => { latest.current = { starts, heights, estimate }; }, [starts, heights, estimate]);

  useEffect(() => {
    const root = list.current;
    if (!root) return;
    const clips: HTMLElement[] = [];
    for (let node = root.parentElement; node; node = node.parentElement) if (/auto|scroll|hidden|clip/.test(getComputedStyle(node).overflowY)) clips.push(node);

    /** The visible part of the list, measured from its top. */
    const visible = () => {
      const own = root.getBoundingClientRect().top;
      let top = 0, bottom = window.innerHeight;
      for (const clip of clips) { const box = clip.getBoundingClientRect(); top = Math.max(top, box.top); bottom = Math.min(bottom, box.bottom); }
      return { top: top - own, bottom: Math.max(top, bottom) - own };
    };
    const update = () => {
      const { starts: rows } = latest.current, { top, bottom } = visible();
      const start = indexAt(rows, top - MARGIN), end = indexAt(rows, bottom + MARGIN) + 1;
      setRange((current) => (current.start === start && current.end === end ? current : { start, end }));
    };
    // Drawn in the same frame as the scroll, so a fast scroll never shows an empty list.
    const onScroll = (event: Event) => { if (event.target instanceof Node && event.target.contains(root)) flushSync(update); };

    /*
     * New row heights change the height of the list, and rows that were not drawn before may appear. The browser takes sizes that
     * change while they are being reported for an endless loop, so these elements are watched again from the next frame on.
     */
    const outside = [root, ...clips], waiting = new Set<Element>();
    let measuring = false, frame = 0;
    const watchLater = () => {
      frame ||= requestAnimationFrame(() => { frame = 0; const nodes = [...waiting]; waiting.clear(); for (const node of nodes) resize.observe(node); });
    };
    const resize = new ResizeObserver((entries) => {
      const { heights: known, starts: rows, estimate: expected } = latest.current, changed = new Map<string, number>(), { top } = visible();
      let shift = 0;
      for (const { target, borderBoxSize } of entries) {
        const id = (target as HTMLElement).dataset.row, height = borderBoxSize[0].blockSize;
        if (!id || !height) continue;
        const before = known.get(id) ?? expected;
        if (Math.abs(before - height) < 0.5) continue;
        changed.set(id, height);
        if (rows[Number((target as HTMLElement).dataset.index)] + before <= top) shift += height - before;
      }
      measuring = entries.some(({ target }) => (target as HTMLElement).dataset.row);
      if (changed.size) for (const node of outside) { resize.unobserve(node); waiting.add(node); }
      flushSync(() => { if (changed.size) setHeights((current) => new Map([...current, ...changed])); update(); });
      measuring = false;
      if (waiting.size) watchLater();
      // A row above turned out taller or shorter than expected: keep what is on screen where it is.
      if (shift) (clips.find((clip) => clip.scrollHeight > clip.clientHeight && /auto|scroll/.test(getComputedStyle(clip).overflowY)) ?? document.scrollingElement)?.scrollBy({ top: shift, behavior: 'instant' });
    });
    watcher.current = {
      add: (row) => { if (measuring) waiting.add(row); else resize.observe(row); },
      remove: (row) => { waiting.delete(row); resize.unobserve(row); }
    };
    for (const node of [...outside, ...root.children]) resize.observe(node);
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    window.addEventListener('resize', update);
    return () => {
      resize.disconnect(); cancelAnimationFrame(frame); watcher.current = null;
      document.removeEventListener('scroll', onScroll, { capture: true });
      window.removeEventListener('resize', update);
    };
  }, []);

  const watchRow = useCallback((row: HTMLLIElement | null) => {
    if (!row) return;
    watcher.current?.add(row);
    return () => { watcher.current?.remove(row); };
  }, []);

  const complete = items.length <= DRAW_ALL, start = complete ? 0 : Math.min(range.start, items.length), end = complete ? items.length : Math.min(range.end, items.length);
  const drawn = Array.from({ length: Math.max(0, end - start) }, (_, index) => start + index);
  // The focused row stays on the page while it is scrolled out of view, so the keyboard keeps its place.
  const focused = complete || focusedId === null ? -1 : items.findIndex((item) => item.id === focusedId);
  if (focused >= 0 && focused < start) drawn.unshift(focused); else if (focused >= end) drawn.push(focused);

  return (
    <ul
      ref={list}
      // Safari drops the list role from lists without markers.
      // eslint-disable-next-line jsx-a11y/no-redundant-roles
      role="list"
      aria-label={label}
      className="relative shrink-0 [overflow-anchor:none]"
      style={{ height: Math.max(0, starts[items.length] - gap) }}
      onFocus={(event) => setFocusedId((event.target as HTMLElement).closest<HTMLElement>('[data-row]')?.dataset.row ?? null)}
      // Leaving is reported before arriving. Removing the row in between would lose the focus, and so would switching windows.
      onBlur={(event) => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setFocusedId(null); }}
    >
      {drawn.map((index) => (
        <li key={items[index].id} ref={watchRow} data-row={items[index].id} data-index={index} aria-setsize={items.length} aria-posinset={index + 1}
          className="absolute inset-x-0" style={{ top: starts[index] }}>
          {children(items[index])}
        </li>
      ))}
    </ul>
  );
}
