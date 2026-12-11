import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { auditChannel } from './audit.js';
import { listChannels } from './channel-catalog.js';
import { ingestEngine } from './ingest-engine.js';
import { ensureAllVideoDetails } from './video-info.js';

/**
 * Atualização diária: relê a lista de vídeos de cada canal indexado e põe os vídeos novos na fila.
 * Só os novos (publicados desde a última leitura): um canal indexado em parte não vira "indexar tudo".
 */

const SETTINGS_FILE = path.join(config.dataDir, 'auto-index.json');
const CHECK_EVERY_MS = 10 * 60_000;

export interface AutoIndexSettings {
  enabled: boolean;
  /** Hora do dia (0–23, horário local) em que roda */
  hour: number;
  lastRunAt: string | null;
  lastResult: Array<{ channelHandle: string; title: string; newVideos: number; error?: string }>;
}

export interface AutoIndexStatus extends AutoIndexSettings {
  running: boolean;
  nextRunAt: string | null;
}

let settings: AutoIndexSettings = { enabled: true, hour: 4, lastRunAt: null, lastResult: [] };
try {
  settings = { ...settings, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8')) };
} catch {
  // Sem configuração salva: ligada, às 4 h
}
let running = false;

const save = () => fs.promises.writeFile(SETTINGS_FILE, JSON.stringify(settings, null, 2)).catch(() => {});

/** Próximo horário agendado: hoje na hora marcada, ou amanhã se já passou (ou se já rodou hoje) */
function nextRun(from = new Date()): Date {
  const next = new Date(from);
  next.setHours(settings.hour, 0, 0, 0);
  // Nunca rodou: não dispara na hora em que é ligada, espera o próximo horário marcado
  const ranToday = !settings.lastRunAt || new Date(settings.lastRunAt) >= next;
  if (next <= from && ranToday) next.setDate(next.getDate() + 1);
  else if (next <= from && !ranToday) return from; // atrasada (PC estava desligado na hora): roda já
  return next;
}

export function getAutoIndexStatus(): AutoIndexStatus {
  return { ...settings, running, nextRunAt: settings.enabled ? nextRun().toISOString() : null };
}

export function updateAutoIndex(patch: Partial<Pick<AutoIndexSettings, 'enabled' | 'hour'>>): AutoIndexStatus {
  if (typeof patch.enabled === 'boolean') settings.enabled = patch.enabled;
  if (Number.isInteger(patch.hour) && patch.hour! >= 0 && patch.hour! <= 23) settings.hour = patch.hour!;
  save();
  return getAutoIndexStatus();
}

export async function runAutoIndex(): Promise<AutoIndexStatus> {
  if (running) return getAutoIndexStatus();
  running = true;
  const result: AutoIndexSettings['lastResult'] = [];
  try {
    const channels = (await listChannels()).filter((c) => c.chunks > 0);
    for (const channel of channels) {
      try {
        const before = new Set(await readVideoIds(channel.handle)); // lista antes de atualizar
        const audit = await auditChannel(channel.handle, { refreshChannelList: true, maxVideos: 0 });
        const fresh = audit.videos.filter((v) => !before.has(v.videoId) && v.status === 'pending');
        if (fresh.length > 0) {
          ingestEngine.enqueue(channel.handle, fresh.length, true);
          ensureAllVideoDetails(channel.handle).catch(() => {}); // datas exatas para as estatísticas
        }
        result.push({ channelHandle: channel.handle, title: channel.title, newVideos: fresh.length });
      } catch (err) {
        result.push({ channelHandle: channel.handle, title: channel.title, newVideos: 0, error: (err as Error).message });
      }
    }
  } finally {
    running = false;
    settings.lastRunAt = new Date().toISOString();
    settings.lastResult = result;
    save();
  }
  return getAutoIndexStatus();
}

async function readVideoIds(channelHandle: string): Promise<string[]> {
  try {
    const file = path.join(config.dataDir, 'channels', channelHandle.replace(/^@/, ''), 'metadata.json');
    const meta = JSON.parse(await fs.promises.readFile(file, 'utf-8'));
    return (meta.videos ?? []).map((v: { id: string }) => v.id);
  } catch {
    return [];
  }
}

/** Confere a cada 10 min se chegou a hora (funciona mesmo se o PC dormiu ou o servidor reiniciou) */
export function startAutoIndexScheduler() {
  const tick = () => {
    if (settings.enabled && !running && nextRun() <= new Date()) runAutoIndex().catch(() => {});
  };
  setTimeout(tick, 60_000);
  setInterval(tick, CHECK_EVERY_MS).unref();
}
