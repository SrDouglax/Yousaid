import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { motion, useReducedMotion } from 'motion/react';

const RED = '255 77 79';
const HOT = '255 190 170';
const SPARKS = 30;

// Granulado para o clarão (ruído fractal em SVG)
const GRAIN = `url("data:image/svg+xml,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160"><filter id="n"><feTurbulence type="fractalNoise" baseFrequency="0.85" numOctaves="3" stitchTiles="stitch"/><feColorMatrix values="0 0 0 0 1  0 0 0 0 0.55  0 0 0 0 0.5  0 0 0 1.1 -0.5"/></filter><rect width="100%" height="100%" filter="url(#n)"/></svg>'
)}")`;

/** Aleatório a partir de uma semente: as duas camadas do mesmo disparo sorteiam as mesmas faíscas */
function seeded(seed: number) {
  let a = seed * 2654435761;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface ImpactBurstProps {
  trigger: number;
  originRef: React.RefObject<HTMLElement | null>;
  /**
   * Desenha dentro deste elemento (recortado nele) em vez de no fundo da página: repete o efeito entre
   * o vidro da barra fixa e o card de busca, alinhado com o do fundo.
   */
  slotRef?: React.RefObject<HTMLElement | null>;
}

/**
 * Impacto ao ligar o modo profundo: um clarão granulado acende em volta de `originRef` e faíscas voam
 * dele, apagando no caminho. Por padrão fica no fundo da página, atrás do conteúdo.
 */
export const ImpactBurst: React.FC<ImpactBurstProps> = ({ trigger, originRef, slotRef }) => {
  const reduced = useReducedMotion();
  const [origin, setOrigin] = useState<{ x: number; y: number; reach: number; target: HTMLElement } | null>(null);
  // A barra é remontada ao trocar da tela inicial para os resultados: só um clique novo dispara
  const fired = useRef(trigger);

  useLayoutEffect(() => {
    if (trigger === fired.current) return;
    fired.current = trigger;
    if (reduced || !originRef.current) return;
    const target = slotRef ? slotRef.current : document.body;
    if (!target) return;
    const box = originRef.current.getBoundingClientRect();
    const x = box.left + box.width / 2;
    const y = box.top + box.height / 2;
    // Até o canto mais distante da tela
    const reach = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
    // Dentro do encaixe, as posições são relativas a ele
    const offset = slotRef ? target.getBoundingClientRect() : { left: 0, top: 0 };
    setOrigin({ x: x - offset.left, y: y - offset.top, reach, target });
  }, [trigger, reduced, originRef, slotRef]);

  const sparks = useMemo(() => {
    const random = seeded(trigger);
    return Array.from({ length: SPARKS }, () => ({
      angle: random() * Math.PI * 2,
      distance: 0.18 + random() * 0.5,
      size: 1.5 + random() * 2.5,
      duration: 0.8 + random() * 0.9,
      delay: random() * 0.12
    }));
  }, [trigger]);

  if (!origin) return null;
  const { x, y, reach } = origin;

  return createPortal(
    <div
      key={trigger}
      aria-hidden
      className={slotRef ? 'pointer-events-none absolute inset-0 overflow-hidden' : 'pointer-events-none fixed inset-0 -z-10 overflow-hidden'}
    >
      <motion.span
        className="absolute rounded-full"
        style={{
          left: x - reach * 0.6,
          top: y - reach * 0.6,
          width: reach * 1.2,
          height: reach * 1.2,
          background: `${GRAIN}, radial-gradient(closest-side, rgb(${RED} / 0.2), rgb(${RED} / 0.06) 45%, transparent 75%)`,
          backgroundBlendMode: 'overlay, normal',
          maskImage: 'radial-gradient(closest-side, #000 30%, transparent 80%)'
        }}
        initial={{ opacity: 0, scale: 0.2 }}
        animate={{ opacity: [0, 1, 0], scale: [0.2, 0.9, 1.1] }}
        transition={{ duration: 2.2, times: [0, 0.18, 1], ease: 'easeOut' }}
      />

      {sparks.map((s, i) => (
        <motion.span
          key={i}
          className="absolute rounded-full"
          style={{
            left: x - s.size / 2,
            top: y - s.size / 2,
            width: s.size,
            height: s.size,
            background: `rgb(${HOT})`,
            boxShadow: `0 0 ${s.size * 3}px rgb(${RED} / 0.9)`
          }}
          initial={{ x: 0, y: 0, opacity: 0, scale: 1 }}
          animate={{
            x: Math.cos(s.angle) * reach * s.distance,
            y: Math.sin(s.angle) * reach * s.distance,
            opacity: [0, 1, 0],
            scale: [1, 1, 0.3]
          }}
          transition={{ duration: s.duration, delay: s.delay, ease: [0.16, 1, 0.3, 1], opacity: { duration: s.duration, delay: s.delay, times: [0, 0.08, 1] } }}
        />
      ))}
    </div>,
    origin.target
  );
};
