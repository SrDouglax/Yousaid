/**
 * Cloudflare Turnstile sob demanda: o script só carrega na primeira ação protegida e, na maioria das vezes,
 * resolve sozinho. Se a Cloudflare quiser um clique, aparece um cartão embaixo, no centro da tela.
 */

interface TurnstileApi {
  render: (el: HTMLElement, options: Record<string, unknown>) => string;
  execute: (id: string) => void;
  reset: (id: string) => void;
}

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let siteKey: Promise<string | null> | null = null;
let script: Promise<TurnstileApi> | null = null;
interface Widget {
  id: string;
  pending: { resolve: (token: string) => void; reject: (err: Error) => void } | null;
}

let widget: Widget | null = null;

const getSiteKey = () =>
  (siteKey ??= fetch('/api/whoami')
    .then((res) => res.json())
    .then((data) => (typeof data.turnstileSiteKey === 'string' ? data.turnstileSiteKey : null))
    .catch(() => null));

const loadScript = () =>
  (script ??= new Promise<TurnstileApi>((resolve, reject) => {
    const el = document.createElement('script');
    el.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    el.async = true;
    el.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error('Turnstile indisponível')));
    el.onerror = () => {
      script = null;
      reject(new Error('Não foi possível carregar a verificação.'));
    };
    document.head.appendChild(el);
  }));

/** Token de uso único para mandar junto da ação; null quando o servidor não usa Turnstile */
export async function getTurnstileToken(): Promise<string | null> {
  const key = await getSiteKey();
  if (!key) return null;
  const api = await loadScript();
  if (!widget) {
    // Cartão no tema do site; fica invisível e só aparece se a Cloudflare pedir um clique
    const card = document.createElement('div');
    card.className = 'turnstile-card';
    const box = document.createElement('div');
    card.append(box);
    document.body.appendChild(card);
    const state: Widget = { id: '', pending: null };
    state.id = api.render(box, {
      sitekey: key,
      execution: 'execute',
      appearance: 'interaction-only',
      theme: 'dark',
      language: 'pt-br',
      'before-interactive-callback': () => card.classList.add('turnstile-card-open'),
      'after-interactive-callback': () => card.classList.remove('turnstile-card-open'),
      callback: (token: string) => {
        card.classList.remove('turnstile-card-open');
        state.pending?.resolve(token);
        state.pending = null;
      },
      'error-callback': () => {
        card.classList.remove('turnstile-card-open');
        state.pending?.reject(new Error('Não deu para confirmar que você é uma pessoa. Tente de novo.'));
        state.pending = null;
      }
    });
    widget = state;
  }
  const current = widget;
  return new Promise<string>((resolve, reject) => {
    current.pending?.reject(new Error('cancelado'));
    current.pending = { resolve, reject };
    api.reset(current.id);
    api.execute(current.id);
  });
}
