import { useEffect, useState } from 'react';

export interface Suggestions {
  questions: string[];
  topics: string[];
}

const cache = new Map<string, Suggestions>();

/** Sugestões geradas para o canal (perguntas para Consultar, temas para o 3D) */
export function useSuggestions(channelHandle: string): Suggestions | null {
  const [value, setValue] = useState<Suggestions | null>(() => cache.get(channelHandle) ?? null);

  useEffect(() => {
    let cancelled = false;
    setValue(cache.get(channelHandle) ?? null);
    fetch(`/api/suggestions?channel=${encodeURIComponent(channelHandle)}`)
      .then((res) => res.json())
      .then((data: Suggestions) => {
        cache.set(channelHandle, data);
        if (!cancelled) setValue(data);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [channelHandle]);

  return value;
}
