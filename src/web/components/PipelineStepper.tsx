import React, { useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { Check, ChevronDown } from 'lucide-react';
import { PipelineStepState } from '../types.js';
import { Spinner, cx } from './ui.js';

interface PipelineStepperProps {
  steps: PipelineStepState[];
  isCompleted: boolean;
  totalLatencySec?: string;
  /** Conteúdo extra à direita da linha de status (ex.: info do snapshot) */
  trailing?: React.ReactNode;
}

export const PipelineStepper: React.FC<PipelineStepperProps> = ({
  steps,
  isCompleted,
  totalLatencySec,
  trailing
}) => {
  const [isExpanded, setIsExpanded] = useState(false);
  const running = steps.find((s) => s.status === 'running');
  const doneCount = steps.filter((s) => s.status === 'completed').length;

  return (
    <div>
      <div className="flex items-center gap-3 text-xs text-fg-3">
        <button
          type="button"
          onClick={() => setIsExpanded(!isExpanded)}
          className="-ml-1.5 inline-flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 transition-colors hover:bg-white/[0.05] hover:text-fg-2"
        >
          {isCompleted ? (
            <Check size={13} className="text-ok" />
          ) : (
            <Spinner className="size-3 text-fg-2" />
          )}
          <span>
            {isCompleted
              ? `Respondido em ${totalLatencySec}s`
              : running?.title ?? `Etapa ${Math.min(doneCount + 1, steps.length)} de ${steps.length}`}
          </span>
          <ChevronDown size={13} className={cx('transition-transform', isExpanded && 'rotate-180')} />
        </button>
        {trailing && <div className="ml-auto flex items-center gap-3">{trailing}</div>}
      </div>

      <AnimatePresence initial={false}>
        {isExpanded && (
          <motion.ol
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.18 }}
            className="overflow-hidden"
          >
            <div className="mt-2 space-y-px border-l border-line pl-4">
              {steps.map((step) => (
                <li
                  key={step.name}
                  className={cx(
                    'flex items-baseline gap-3 py-1.5 text-xs',
                    step.status === 'pending' && 'opacity-40'
                  )}
                >
                  <span className="w-40 shrink-0 text-fg-2">{step.title}</span>
                  <span className="min-w-0 flex-1 truncate text-fg-3" title={step.message}>
                    {step.message}
                  </span>
                  {step.badge && <span className="shrink-0 font-mono text-fg-4">{step.badge}</span>}
                </li>
              ))}
            </div>
          </motion.ol>
        )}
      </AnimatePresence>
    </div>
  );
};
