import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { motion, useIsPresent, useReducedMotion } from 'motion/react';

export type SheetSnap = 'peek' | 'half' | 'full';

interface MobileSheetProps {
  children: React.ReactNode;
  initial?: SheetSnap;
  /** Espaço livre no topo quando cheia (a barra de busca) */
  topGap?: number;
  onHeight?: (px: number) => void;
  onClose?: () => void;
}

const PEEK = 148;
const SNAPS: SheetSnap[] = ['peek', 'half', 'full'];

/** Gaveta de baixo com três alturas; arrasta pela alça e, da menor, puxar para baixo fecha */
export const MobileSheet: React.FC<MobileSheetProps> = ({ children, initial = 'half', topGap = 64, onHeight, onClose }) => {
  const reduced = useReducedMotion();
  const present = useIsPresent();
  const ref = useRef<HTMLDivElement>(null);
  const [parentH, setParentH] = useState(0);
  const [snap, setSnap] = useState<SheetSnap>(initial);
  const [dragH, setDragH] = useState<number | null>(null);
  const drag = useRef<{ y: number; h: number; t: number } | null>(null);
  const dragged = useRef(false);

  useLayoutEffect(() => {
    const parent = ref.current?.parentElement;
    if (!parent) return;
    const update = () => setParentH(parent.clientHeight);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);

  const heightOf = (s: SheetSnap) => {
    const full = Math.max(PEEK, parentH - topGap);
    return s === 'peek' ? Math.min(PEEK, full) : s === 'half' ? Math.max(PEEK, Math.round(parentH * 0.5)) : full;
  };
  const height = dragH ?? heightOf(snap);

  const onHeightRef = useRef(onHeight);
  onHeightRef.current = onHeight;
  // Ao fechar, libera o espaço já no começo da saída, não quando a animação termina
  useEffect(() => {
    if (parentH) onHeightRef.current?.(present ? height : 0);
  }, [height, parentH, present]);
  useEffect(() => () => onHeightRef.current?.(0), []);

  const release = (y: number) => {
    const d = drag.current;
    drag.current = null;
    if (!d) return;
    const moved = d.y - y;
    dragged.current = Math.abs(moved) > 4;
    const velocity = moved / Math.max(1, performance.now() - d.t);
    const current = d.h + moved;
    setDragH(null);
    if (current < PEEK * 0.6 || (snap === 'peek' && moved < -40)) {
      if (onClose) return onClose();
    }
    let index = SNAPS.map((s) => Math.abs(heightOf(s) - current)).reduce((best, dist, i, all) => (dist < all[best] ? i : best), 0);
    if (Math.abs(velocity) > 0.5) index = SNAPS.indexOf(snap) + Math.sign(velocity);
    setSnap(SNAPS[Math.min(SNAPS.length - 1, Math.max(0, index))]);
  };

  return (
    <motion.div
      ref={ref}
      initial={{ y: '100%' }}
      animate={{ y: 0, height }}
      exit={{ y: '100%' }}
      transition={dragH !== null ? { duration: 0 } : reduced ? { duration: 0.15 } : { type: 'spring', stiffness: 420, damping: 40 }}
      className="absolute inset-x-0 bottom-0 z-20 flex flex-col overflow-hidden rounded-t-2xl bg-surface/95 shadow-2xl ring-1 ring-line-strong backdrop-blur-md"
    >
      <div
        className="flex h-6 shrink-0 cursor-grab touch-none items-center justify-center active:cursor-grabbing"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { y: e.clientY, h: height, t: performance.now() };
        }}
        onPointerMove={(e) => {
          const d = drag.current;
          if (d) setDragH(Math.min(heightOf('full'), Math.max(40, d.h + d.y - e.clientY)));
        }}
        onPointerUp={(e) => release(e.clientY)}
        onPointerCancel={(e) => release(e.clientY)}
        onClick={() => !dragged.current && snap === 'peek' && setSnap('half')}
      >
        <span className="h-1 w-9 rounded-full bg-fg-4/50" />
      </div>
      <div className="flex min-h-0 flex-1 flex-col">{children}</div>
    </motion.div>
  );
};
