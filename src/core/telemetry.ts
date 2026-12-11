import os from 'node:os';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { vectorStore } from './vector-store.js';
import { auditChannel } from './audit.js';

const execAsync = promisify(exec);

export interface SystemTelemetry {
  gpu: {
    available: boolean;
    name: string;
    vramUsedMb: number;
    vramTotalMb: number;
    tempC: number;
    gpuUtilPercent: number;
    powerDrawW: number;
    fanSpeedPercent: number;
    driverVersion: string;
    cudaVersion: string;
  };
  system: {
    cpuModel: string;
    cpuCores: number;
    loadAvg: number;
    ramUsedMb: number;
    ramTotalMb: number;
    nodeRssMb: number;
    uptimeSeconds: number;
  };
  embedder: {
    status: 'online' | 'offline';
    latencyMs: number;
    device: string;
    deviceName: string;
    model: string;
  };
  library: {
    channelHandle: string;
    channelTitle: string;
    totalDiscovered: number;
    totalIndexed: number;
    totalPending: number;
    totalNoSubtitles: number;
    totalChunks: number;
  };
}

export async function getSystemTelemetry(channelHandle: string): Promise<SystemTelemetry> {
  let gpuData = {
    available: false,
    name: 'N/A',
    vramUsedMb: 0,
    vramTotalMb: 0,
    tempC: 0,
    gpuUtilPercent: 0,
    powerDrawW: 0,
    fanSpeedPercent: 0,
    driverVersion: '',
    cudaVersion: ''
  };

  try {
    const { stdout } = await execAsync(
      'nvidia-smi --query-gpu=name,memory.used,memory.total,temperature.gpu,utilization.gpu,power.draw,fan.speed,driver_version --format=csv,noheader,nounits'
    );
    const parts = stdout.trim().split(',').map((p) => p.trim());
    if (parts.length >= 8) {
      gpuData = {
        available: true,
        name: parts[0],
        vramUsedMb: parseFloat(parts[1]) || 0,
        vramTotalMb: parseFloat(parts[2]) || 0,
        tempC: parseFloat(parts[3]) || 0,
        gpuUtilPercent: parseFloat(parts[4]) || 0,
        powerDrawW: parseFloat(parts[5]) || 0,
        fanSpeedPercent: parseFloat(parts[6]) || 0,
        driverVersion: parts[7],
        cudaVersion: '13.0'
      };
    }
  } catch {}

  let embedderData: {
    status: 'online' | 'offline';
    latencyMs: number;
    device: string;
    deviceName: string;
    model: string;
  } = {
    status: 'offline',
    latencyMs: 0,
    device: 'cpu (fallback)',
    deviceName: 'CPU',
    model: 'BAAI/bge-m3'
  };

  const startT = performance.now();
  try {
    const res = await fetch('http://127.0.0.1:8000/health', { signal: AbortSignal.timeout(600) });
    const latency = Math.round(performance.now() - startT);
    if (res.ok) {
      const data = (await res.json()) as any;
      embedderData = {
        status: 'online',
        latencyMs: latency,
        device: data.device || 'cuda',
        deviceName: data.device_name || 'NVIDIA GeForce RTX 5060',
        model: 'BAAI/bge-m3'
      };
    }
  } catch {}

  const cpus = os.cpus();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();

  let libraryData = {
    channelHandle,
    channelTitle: channelHandle,
    totalDiscovered: 0,
    totalIndexed: 0,
    totalPending: 0,
    totalNoSubtitles: 0,
    totalChunks: 0
  };

  try {
    const report = await auditChannel(channelHandle, { refreshChannelList: false, wait: false });
    libraryData = {
      channelHandle,
      channelTitle: report.channelTitle,
      totalDiscovered: report.totalDiscovered,
      totalIndexed: report.totalIndexed,
      totalPending: report.totalPending,
      totalNoSubtitles: report.totalNoSubtitles,
      totalChunks: report.totalChunks
    };
  } catch {}

  return {
    gpu: gpuData,
    system: {
      cpuModel: cpus[0]?.model || 'Desconhecido',
      cpuCores: cpus.length,
      loadAvg: Math.round(os.loadavg()[0] * 10) / 10,
      ramUsedMb: Math.round((totalMem - freeMem) / (1024 * 1024)),
      ramTotalMb: Math.round(totalMem / (1024 * 1024)),
      nodeRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
      uptimeSeconds: Math.round(process.uptime())
    },
    embedder: embedderData,
    library: libraryData
  };
}
