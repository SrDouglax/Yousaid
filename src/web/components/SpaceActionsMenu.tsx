import React, { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { actionsFor, type ActionCategory, type ActionDef, type ActionId, type SpaceLevel } from '../space-actions.js';
import { Button, Segmented, Spinner, cx } from './ui.js';

const CATEGORIES: ActionCategory[] = ['Tema', 'Vídeo', 'Trecho', 'Busca'];
const KINDS: Array<{ kind: ActionDef['kind']; label: string }> = [
  { kind: 'descoberta', label: 'Descobertas' },
  { kind: 'explorar', label: 'Explorar' }
];
export const TOUR_SIZES = [3, 5, 8] as const;

interface SpaceActionsMenuProps {
  level: SpaceLevel;
  busy: ActionId | null;
  error: string | null;
  onRun: (id: ActionId, extra?: { from?: string; to?: string }) => void;
  tourSize: number;
  onTourSize: (size: number) => void;
}

export const SpaceActionsMenu: React.FC<SpaceActionsMenuProps> = ({ level, busy, error, onRun, tourSize, onTourSize }) => {
  // Tudo recolhido ao abrir: escolhe-se primeiro a categoria
  const [open, setOpen] = useState<ActionCategory | null>(null);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const actions = actionsFor(level);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
      {error && <p className="mx-1 mt-0.5 mb-1.5 rounded-lg bg-warn/10 px-3 py-2 text-xs text-warn">{error}</p>}
      {CATEGORIES.map((category) => {
        const items = actions.filter((a) => a.category === category);
        if (!items.length) return null;
        const expanded = open === category;
        return (
          <section key={category}>
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setOpen(expanded ? null : category)}
              className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2.5 text-left transition-colors hover:bg-white/[0.04]"
            >
              <ChevronRight size={14} className={cx('shrink-0 text-fg-4 transition-transform', expanded && 'rotate-90')} />
              <span className="flex-1 text-[13px] font-medium text-fg-2">{category}</span>
              <span className="font-mono text-[11px] text-fg-4 tabular-nums">{items.length}</span>
            </button>
            {expanded && (
              <div className="mb-1 ml-3 border-l border-line pl-1.5">
                {KINDS.map(({ kind, label }) => {
                  const group = items.filter((a) => a.kind === kind);
                  if (!group.length) return null;
                  return (
                    <React.Fragment key={kind}>
                      {category !== 'Busca' && (
                        <h4 className="px-2.5 pt-2 pb-0.5 text-[10px] font-medium tracking-wider text-fg-4 uppercase">{label}</h4>
                      )}
                      {group.map((action) =>
                        action.id === 'busca' ? (
                          <form
                            key={action.id}
                            className="flex flex-col gap-1.5 rounded-lg p-2.5"
                            onSubmit={(e) => {
                              e.preventDefault();
                              onRun('busca', { from, to });
                            }}
                          >
                            <span className="text-xs leading-relaxed text-fg-4">{action.description}</span>
                            <div className="mt-1 flex items-center gap-1.5">
                              <input
                                value={from}
                                onChange={(e) => setFrom(e.target.value)}
                                placeholder="Uma coisa…"
                                maxLength={200}
                                className="h-8 min-w-0 flex-1 rounded-lg bg-white/[0.04] px-2.5 text-xs ring-1 ring-line outline-none placeholder:text-fg-4 focus:ring-fg/25"
                              />
                              <span className="shrink-0 text-xs text-fg-4">e</span>
                              <input
                                value={to}
                                onChange={(e) => setTo(e.target.value)}
                                placeholder="Outra coisa…"
                                maxLength={200}
                                className="h-8 min-w-0 flex-1 rounded-lg bg-white/[0.04] px-2.5 text-xs ring-1 ring-line outline-none placeholder:text-fg-4 focus:ring-fg/25"
                              />
                            </div>
                            <Button
                              type="submit"
                              size="sm"
                              className="mt-1 self-end"
                              disabled={!from.trim() || !to.trim() || busy !== null}
                            >
                              {busy === 'busca' && <Spinner className="size-3" />} Buscar as duas
                            </Button>
                          </form>
                        ) : (
                          <div
                            key={action.id}
                            className="flex items-start gap-2 rounded-lg transition-colors hover:bg-white/[0.04]"
                          >
                            <button
                              type="button"
                              disabled={busy !== null}
                              onClick={() => onRun(action.id)}
                              className={cx(
                                'flex min-w-0 flex-1 cursor-pointer flex-col gap-0.5 p-2.5 text-left disabled:cursor-wait',
                                busy !== null && busy !== action.id && 'opacity-50'
                              )}
                            >
                              <span className="flex items-center gap-2 text-[13px] text-fg-2">
                                {action.label}
                                {busy === action.id && <Spinner className="size-3 text-fg-3" />}
                              </span>
                              <span className="text-xs leading-relaxed text-fg-4">{action.description}</span>
                            </button>
                            {action.id === 'volta' && (
                              <Segmented
                                className="mt-2 mr-2"
                                value={tourSize}
                                onChange={onTourSize}
                                options={TOUR_SIZES.map((n) => ({
                                  value: n,
                                  label: String(n),
                                  hint: `${n} temas`
                                }))}
                              />
                            )}
                          </div>
                        )
                      )}
                    </React.Fragment>
                  );
                })}
                {category === 'Tema' && (
                  <p className="px-2.5 pt-1 pb-2 text-[11px] leading-relaxed text-fg-4">
                    Usam os temas do painel de visualização. Com um tema isolado lá, ele vira o ponto de partida dos sorteios.
                  </p>
                )}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
};
