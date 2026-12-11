import { useCallback, useEffect, useState } from 'react';

type HistoryMode = 'push' | 'replace';

const URL_CHANGE_EVENT = 'urlstatechange';

/** Atualiza chaves da query string preservando as demais. `null` remove a chave. */
export function setUrlParams(updates: Record<string, string | null>, mode: HistoryMode = 'replace') {
  const params = new URLSearchParams(window.location.search);
  for (const [key, value] of Object.entries(updates)) {
    if (value === null || value === '') params.delete(key);
    else params.set(key, value);
  }
  const search = params.toString();
  const url = window.location.pathname + (search ? `?${search}` : '');
  if (url === window.location.pathname + window.location.search) return;
  window.history[mode === 'push' ? 'pushState' : 'replaceState'](null, '', url);
  window.dispatchEvent(new Event(URL_CHANGE_EVENT));
}

function readParam<T extends string>(key: string, fallback: T, allowed?: readonly T[]): T {
  const raw = new URLSearchParams(window.location.search).get(key) as T | null;
  if (raw === null) return fallback;
  return allowed && !allowed.includes(raw) ? fallback : raw;
}

/**
 * Estado sincronizado com um parâmetro da URL (sobrevive ao F5 e pode ser compartilhado).
 * O valor padrão não é escrito na URL, para mantê-la limpa.
 */
export function useUrlState<T extends string>(
  key: string,
  fallback: T,
  options: { allowed?: readonly T[]; history?: HistoryMode } = {}
): [T, (value: T) => void] {
  const { allowed, history = 'replace' } = options;
  const [value, setValue] = useState<T>(() => readParam(key, fallback, allowed));

  useEffect(() => {
    const sync = () => setValue(readParam(key, fallback, allowed));
    window.addEventListener('popstate', sync);
    window.addEventListener(URL_CHANGE_EVENT, sync);
    return () => {
      window.removeEventListener('popstate', sync);
      window.removeEventListener(URL_CHANGE_EVENT, sync);
    };
  }, [key, fallback, allowed]);

  const update = useCallback(
    (next: T) => {
      setValue(next);
      setUrlParams({ [key]: next === fallback ? null : next }, history);
    },
    [key, fallback, history]
  );

  return [value, update];
}
