import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, '../.env') });

export const config = {
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  geminiModel: process.env.GEMINI_MODEL || 'gemini-3.8-flash',
  /** Modelo do modo agente (padrão: o mesmo das respostas) */
  agentModel: process.env.AGENT_MODEL || process.env.GEMINI_MODEL || 'gemini-3.8-flash',
  /** Resposta do modo normal; ANSWER_THINKING como o AGENT_THINKING */
  answerModel: process.env.ANSWER_MODEL || process.env.GEMINI_MODEL || 'gemini-3.8-flash',
  answerThinking: process.env.ANSWER_THINKING?.toUpperCase() || '',
  /** Nível de pensamento do agente (MINIMAL, LOW, MEDIUM, HIGH); vazio usa o padrão do modelo, que no Lite é não pensar */
  agentThinking: process.env.AGENT_THINKING?.toUpperCase() || '',
  /** Tarefas simples e estruturadas (planejar a busca, sugestões do canal): um modelo mais barato basta */
  lightModel: process.env.LIGHT_MODEL || process.env.GEMINI_MODEL || 'gemini-3.8-flash',
  port: Number(process.env.PORT) || 3000,
  /** 127.0.0.1 quando exposto pelo Cloudflare Tunnel (só o túnel acessa); 0.0.0.0 abre para a rede local */
  host: process.env.HOST || '0.0.0.0',
  /** Canal usado quando uma requisição ou comando não informa nenhum (opcional) */
  defaultChannel: process.env.DEFAULT_CHANNEL || '',
  dataDir: path.resolve(__dirname, '../data')
};
