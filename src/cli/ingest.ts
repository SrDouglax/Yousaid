import { config } from '../config.js';
import { YouTubeScraper } from '../core/scraper.js';
import { chunkTranscript } from '../core/chunker.js';
import { embedder } from '../core/embedder.js';
import { vectorStore } from '../core/vector-store.js';

async function main() {
  const args = process.argv.slice(2);
  let channel = config.defaultChannel;
  let limit = 5;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--channel' && args[i + 1]) {
      channel = args[i + 1];
      i++;
    } else if (args[i] === '--limit' && args[i + 1]) {
      limit = parseInt(args[i + 1], 10);
      i++;
    }
  }

  if (!channel) {
    console.log('Informe o canal com --channel @handle (ou defina DEFAULT_CHANNEL no .env).');
    process.exit(1);
  }

  console.log(`\n========================================`);
  console.log(`🚀 Iniciando Ingestão do Canal: ${channel}`);
  console.log(`🎯 Limite de vídeos: ${limit}`);
  console.log(`========================================\n`);

  const scraper = new YouTubeScraper();
  console.log(`🔍 Resolvendo identificador do canal...`);
  const { channelId, title } = await scraper.resolveChannelId(channel);
  console.log(`✅ Canal identificado: "${title}" (ID: ${channelId})`);

  console.log(`\n📺 Buscando lista de vídeos...`);
  const videos = await scraper.fetchChannelVideos(channelId, limit);
  console.log(`Found ${videos.length} vídeos para processamento.`);

  let totalChunksIngested = 0;

  for (let idx = 0; idx < videos.length; idx++) {
    const video = videos[idx];
    console.log(`\n[${idx + 1}/${videos.length}] Processando: "${video.title}"`);

    let transcriptData = await scraper.getCachedTranscript(channel, video.id);
    if (!transcriptData) {
      console.log(`  -> Baixando transcrição do YouTube...`);
      const segments = await scraper.fetchTranscript(video.id);
      if (segments.length === 0) {
        console.log(`  ⚠️ Sem legendas disponíveis para este vídeo. Pulando.`);
        continue;
      }
      transcriptData = {
        videoId: video.id,
        title: video.title,
        channelHandle: channel,
        publishedAt: video.publishedAt,
        segments
      };
      await scraper.saveRawData(channel, transcriptData);
      console.log(`  -> Transcrição salva (${segments.length} trechos).`);
    } else {
      console.log(`  -> Usando transcrição em cache (${transcriptData.segments.length} trechos).`);
    }

    const chunks = chunkTranscript(video, channel, transcriptData.segments);
    console.log(`  -> Gerados ${chunks.length} blocos de conhecimento semânticos.`);

    if (chunks.length === 0) continue;

    console.log(`  -> Gerando embeddings com BGE-M3 (py-embedder)...`);
    const texts = chunks.map((c) => c.text);
    const vectors = await embedder.embedBatch(texts);

    console.log(`  -> Armazenando no LanceDB local...`);
    await vectorStore.saveChunks(channel, chunks, vectors);
    totalChunksIngested += chunks.length;
    console.log(`  ✅ Vídeo indexado com sucesso.`);
  }

  const finalCount = await vectorStore.getIndexedCount(channel);
  console.log(`\n========================================`);
  console.log(`🎉 Ingestão Concluída!`);
  console.log(`📊 Total de blocos indexados nesta rodada: ${totalChunksIngested}`);
  console.log(`💾 Total de registros no banco LanceDB: ${finalCount}`);
  console.log(`========================================\n`);
}

main().catch((err) => {
  console.error('\n❌ Erro durante a ingestão:', err);
  process.exit(1);
});
