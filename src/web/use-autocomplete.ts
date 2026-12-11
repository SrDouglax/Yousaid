import { useEffect, useState } from 'react';

export interface CompletionSuggestion {
  continuation: string;
  append: string;
  score: number;
}

export interface NameSuggestion {
  name: string;
  videos: number;
  append?: string;
}

export interface Completion {
  query: string;
  suggestions: CompletionSuggestion[];
  names: NameSuggestion[];
  nameFirst?: boolean;
}

export type CompletionItem = ({ kind: 'name' } & NameSuggestion) | ({ kind: 'phrase' } & CompletionSuggestion);

export function completionItems(c: Completion | null): CompletionItem[] {
  if (!c) return [];
  const names = (c.names ?? []).map((n) => ({ kind: 'name' as const, ...n }));
  const phrases = c.suggestions.map((s) => ({ kind: 'phrase' as const, ...s }));
  return c.nameFirst ? [...names, ...phrases] : phrases;
}

const DEBOUNCE_MS = 160;
const MIN_CHARS = 1;

export function useAutocomplete(channelHandle: string, query: string, enabled: boolean): Completion | null {
  const [value, setValue] = useState<Completion | null>(null);

  useEffect(() => {
    // Texto vazio só prepara os nomes do canal no servidor (a primeira carga leva alguns segundos)
    fetch(`/api/autocomplete?channel=${encodeURIComponent(channelHandle)}&q=`).catch(() => {});
  }, [channelHandle]);

  useEffect(() => {
    if (!enabled || query.trim().length < MIN_CHARS) {
      setValue(null);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetch(`/api/autocomplete?channel=${encodeURIComponent(channelHandle)}&q=${encodeURIComponent(query)}`, { signal: controller.signal })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => data && setValue({ ...data, query }))
        .catch(() => {});
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [channelHandle, query, enabled]);

  // A lista anterior fica enquanto a nova não chega, para não piscar a cada tecla
  return value;
}
