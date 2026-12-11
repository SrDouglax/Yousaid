/**
 * Portão para pedidos ao YouTube, em duas trilhas independentes:
 * - 'api': legendas, detalhes, listas e perfis (InnerTube)
 * - 'audio': download de áudio para o Whisper (yt-dlp), que o YouTube bloqueia bem mais cedo
 * Quando o YouTube limita uma trilha (429 / "confirme que não é um robô"), só ela para por um tempo
 * (5 min, dobrando até 1 h); a outra segue. Ao voltar, só um pedido de teste passa por vez até um dar
 * certo, para não sair uma rajada de pedidos que estavam esperando.
 */

export type YouTubeLane = 'api' | 'audio';

const COOLDOWN_MIN_MS = 5 * 60_000;
const COOLDOWN_MAX_MS = 60 * 60_000;

interface LaneState {
  cooldownUntil: number;
  cooldownMs: number;
  slots: number;
  // Fila por ordem de chegada: quem exige menos pedidos simultâneos não fica para trás para sempre
  waiters: Array<{ limit: number; grant: () => void }>;
  pumpTimer: NodeJS.Timeout | null;
}

const lanes: Record<YouTubeLane, LaneState> = {
  api: { cooldownUntil: 0, cooldownMs: 0, slots: 0, waiters: [], pumpTimer: null },
  audio: { cooldownUntil: 0, cooldownMs: 0, slots: 0, waiters: [], pumpTimer: null }
};
const listeners: Array<(minutes: number, lane: YouTubeLane) => void> = [];

export const isRateLimit = (message: string | undefined) =>
  /RATE_LIMIT|\b429\b|too many requests|not a bot|captcha/i.test(message ?? '');

export const youtubeCooldownUntil = (lane: YouTubeLane = 'api') => {
  const until = lanes[lane].cooldownUntil;
  return until > Date.now() ? until : null;
};

/** Avisa quem quiser (ex.: log da fila) quando uma pausa começa */
export function onRateLimit(listener: (minutes: number, lane: YouTubeLane) => void) {
  listeners.push(listener);
}

export function reportRateLimit(lane: YouTubeLane = 'api') {
  const s = lanes[lane];
  if (s.cooldownUntil > Date.now()) return; // já em pausa: vários pedidos batem juntos
  s.cooldownMs = Math.min(COOLDOWN_MAX_MS, Math.max(COOLDOWN_MIN_MS, s.cooldownMs * 2));
  s.cooldownUntil = Date.now() + s.cooldownMs;
  for (const l of listeners) l(Math.round(s.cooldownMs / 60_000), lane);
}

function reportOk(s: LaneState) {
  if (s.cooldownUntil <= Date.now()) s.cooldownMs = 0;
}

/** Libera os próximos da fila enquanto houver vaga; na pausa, agenda para quando ela acabar */
function pump(s: LaneState) {
  const wait = s.cooldownUntil - Date.now();
  if (wait > 0) {
    if (!s.pumpTimer && s.waiters.length) {
      s.pumpTimer = setTimeout(() => {
        s.pumpTimer = null;
        pump(s);
      }, Math.min(30_000, wait));
    }
    return;
  }
  while (s.waiters.length) {
    const head = s.waiters[0];
    if (s.slots >= (s.cooldownMs > 0 ? 1 : head.limit)) return;
    s.waiters.shift();
    s.slots += 1;
    head.grant();
  }
}

/**
 * Executa um pedido ao YouTube respeitando a pausa da trilha e o limite de pedidos simultâneos
 * (`concurrency` normalmente; 1 enquanto se testa se o bloqueio acabou). Se o pedido
 * esbarrar no limite, registra a pausa e repassa o erro.
 */
export async function throughYouTubeGate<T>(
  task: () => Promise<T>,
  concurrency = 2,
  lane: YouTubeLane = 'api'
): Promise<T> {
  const s = lanes[lane];
  await new Promise<void>((grant) => {
    s.waiters.push({ limit: concurrency, grant });
    pump(s);
  });
  try {
    const result = await task();
    reportOk(s);
    return result;
  } catch (err) {
    if (isRateLimit((err as Error).message)) reportRateLimit(lane);
    throw err;
  } finally {
    s.slots -= 1;
    pump(s);
  }
}
