import {
  isValidElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { CSSProperties, ReactNode } from "react";
import clsx from "clsx";

export interface MarqueeTrackProps {
  items: ReactNode[];
  /** Scroll speed in CSS px/sec. Positive scrolls left, negative scrolls right. */
  velocity: number;
  /** Playback rate multiplier while pointer hovers (1 = keep, 0.3 = slow, 0 = pause). */
  hoverFactor: number;
  /** Gap between chips in CSS px. */
  gap: number;
  /** Horizontal edge-fade width in CSS px. */
  fade?: number;
}

const MAX_CLONE_SETS = 48;

function itemKey(item: ReactNode, idx: number): string {
  if (isValidElement(item) && item.key != null) return String(item.key);
  return String(idx);
}

/**
 * Compositor-only continuous marquee (`M-P1-04` / `PERF-03`).
 *
 * Replaces `motion-plus/react`'s JS `requestAnimationFrame` transform loop with
 * a single CSS `@keyframes` `translate3d` animation on `<ul>`. Steady-state
 * scrolling triggers zero main-thread style recalculations. Hover slow/pause
 * uses Web Animations API `updatePlaybackRate` so the rail slows or pauses at
 * its exact pixel offset without jumping back to 0.
 *
 * Preserves the `.ticker-scroll-wrapper ul`, `.ticker-item`, and `.clone-item`
 * DOM contract expected by `tickerRotation.ts` and Playwright ticker specs.
 */
export default function MarqueeTrack({
  items,
  velocity,
  hoverFactor,
  gap,
  fade = 0,
}: MarqueeTrackProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLUListElement>(null);
  const hoveredRef = useRef(false);

  const [metrics, setMetrics] = useState<{ dist: number; cloneSets: number }>({
    dist: 0,
    cloneSets: 0,
  });

  const itemKeysSignature = useMemo(
    () => items.map((item, idx) => itemKey(item, idx)).join("\0"),
    [items],
  );

  const measure = useCallback(() => {
    const viewport = viewportRef.current;
    const track = trackRef.current;
    if (!viewport || !track) return;

    const originals = track.querySelectorAll<HTMLElement>(":scope > li.ticker-item");
    if (originals.length === 0) {
      setMetrics((prev) => (prev.dist === 0 && prev.cloneSets === 0 ? prev : { dist: 0, cloneSets: 0 }));
      return;
    }

    const firstClone = track.querySelector<HTMLElement>(":scope > li.clone-item");
    let dist = 0;
    if (firstClone && firstClone.offsetLeft > originals[0].offsetLeft) {
      dist = firstClone.offsetLeft - originals[0].offsetLeft;
    } else {
      for (const li of originals) {
        if (li.offsetWidth > 0) dist += li.offsetWidth + gap;
      }
    }

    const viewportW = viewport.clientWidth;
    const cloneSets =
      dist > 0 && viewportW > 0
        ? Math.min(MAX_CLONE_SETS, Math.max(1, Math.ceil(viewportW / dist)))
        : 0;

    setMetrics((prev) =>
      prev.dist === dist && prev.cloneSets === cloneSets ? prev : { dist, cloneSets },
    );
  }, [gap]);

  useLayoutEffect(() => {
    measure();
    const viewport = viewportRef.current;
    const track = trackRef.current;
    if (!viewport || !track || typeof ResizeObserver === "undefined") return;

    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    track
      .querySelectorAll<HTMLElement>(":scope > li.ticker-item")
      .forEach((li) => observer.observe(li));
    return () => observer.disconnect();
  }, [measure, itemKeysSignature, metrics.cloneSets]);

  const speed = Math.abs(velocity);
  const isAnimating = metrics.dist > 0 && speed > 0 && metrics.cloneSets > 0;
  const durationSec = isAnimating ? metrics.dist / speed : 0;

  const syncPlaybackRate = useCallback(() => {
    const track = trackRef.current;
    if (!track || typeof track.getAnimations !== "function") return;
    const rate = hoveredRef.current ? hoverFactor : 1;
    for (const anim of track.getAnimations()) {
      // No `playbackRate !== rate` guard: it lags an async commit, so a quick
      // enter/leave could skip the update and leave the marquee paused.
      anim.updatePlaybackRate(rate);
    }
  }, [hoverFactor]);

  useEffect(() => {
    syncPlaybackRate();
  }, [syncPlaybackRate, isAnimating, durationSec, velocity >= 0]);

  const maskStyle = useMemo<CSSProperties | undefined>(() => {
    if (fade <= 0) return undefined;
    const gradient = `linear-gradient(to right, transparent, black ${fade}px, black calc(100% - ${fade}px), transparent)`;
    return {
      maskImage: gradient,
      WebkitMaskImage: gradient,
    };
  }, [fade]);

  const trackStyle = useMemo<CSSProperties>(() => {
    const style: CSSProperties & { "--marquee-dist"?: string } = {
      gap: `${gap}px`,
    };
    if (isAnimating) {
      style["--marquee-dist"] = `${metrics.dist}px`;
      style.animationDuration = `${durationSec}s`;
    }
    return style;
  }, [gap, isAnimating, metrics.dist, durationSec]);

  return (
    <div
      ref={viewportRef}
      className="scrollr-marquee-viewport flex h-full w-full items-center overflow-hidden"
      style={maskStyle}
      onPointerEnter={() => {
        hoveredRef.current = true;
        syncPlaybackRate();
      }}
      onPointerLeave={() => {
        hoveredRef.current = false;
        syncPlaybackRate();
      }}
    >
      <ul
        ref={trackRef}
        className={clsx(
          "scrollr-marquee-track m-0 flex h-full list-none items-center p-0 will-change-transform",
          isAnimating && (velocity >= 0 ? "scrollr-marquee-left" : "scrollr-marquee-right"),
        )}
        style={trackStyle}
      >
        {items.map((item, idx) => (
          <li
            key={itemKey(item, idx)}
            className="ticker-item flex shrink-0 items-center"
          >
            {item}
          </li>
        ))}
        {Array.from({ length: metrics.cloneSets }, (_, setIdx) =>
          items.map((item, idx) => (
            <li
              key={`clone-${setIdx}-${itemKey(item, idx)}`}
              className="clone-item flex shrink-0 items-center"
              aria-hidden="true"
            >
              {item}
            </li>
          )),
        )}
      </ul>
    </div>
  );
}
