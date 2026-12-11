import React, { useEffect, useRef } from 'react';
import { motion, useReducedMotion } from 'motion/react';

interface GhostWheelProps {
  options: string[];
  index: number;
  onChange: (index: number) => void;
  onAccept: () => void;
}

const ROW = 17;
const WHEEL_STEP = 40;

/**
 * Seletor em rolo (como o de horário do iPhone) para o texto cinza da busca: a opção atual no centro e as
 * vizinhas cortadas acima e abaixo. Gira com a roda do mouse ou deslizando o dedo.
 */
export const GhostWheel: React.FC<GhostWheelProps> = ({ options, index, onChange, onAccept }) => {
  const reduced = useReducedMotion();
  const wheel = useRef(0);
  const touch = useRef<{ y: number; start: number } | null>(null);
  const el = useRef<HTMLSpanElement>(null);

  const step = (to: number) => {
    const next = Math.min(options.length - 1, Math.max(0, to));
    if (next === index) return;
    onChange(next);
    navigator.vibrate?.(4);
  };
  const stepRef = useRef(step);
  stepRef.current = step;
  const indexRef = useRef(index);
  indexRef.current = index;

  // A roda do mouse gira o rolo em vez de rolar a página (precisa de ouvinte não passivo)
  useEffect(() => {
    const node = el.current;
    if (!node) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      wheel.current += e.deltaY;
      if (Math.abs(wheel.current) < WHEEL_STEP) return;
      stepRef.current(indexRef.current + Math.sign(wheel.current));
      wheel.current = 0;
    };
    node.addEventListener('wheel', onWheel, { passive: false });
    return () => node.removeEventListener('wheel', onWheel);
  }, []);

  return (
    <span
      ref={el}
      className="pointer-events-auto relative inline-grid cursor-pointer touch-none select-none [perspective:120px]"
      onTouchStart={(e) => (touch.current = { y: e.touches[0].clientY, start: index })}
      onTouchMove={(e) => {
        if (!touch.current) return;
        step(touch.current.start + Math.round((touch.current.y - e.touches[0].clientY) / ROW));
      }}
      onTouchEnd={() => (touch.current = null)}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onAccept}
    >
      {options.map((text, i) => {
        const offset = i - index;
        const distance = Math.abs(offset);
        return (
          <motion.span
            key={`${i}:${text}`}
            className="col-start-1 row-start-1 whitespace-pre text-fg-4"
            initial={false}
            animate={{
              y: offset * ROW,
              rotateX: reduced ? 0 : offset * -38,
              opacity: distance === 0 ? 1 : distance === 1 ? 0.3 : 0,
              scale: distance === 0 ? 1 : 0.88
            }}
            transition={{ type: 'spring', stiffness: 520, damping: 38 }}
            style={{ transformOrigin: 'left center' }}
          >
            {text}
          </motion.span>
        );
      })}
    </span>
  );
};
