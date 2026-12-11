import { config } from '../config.js';
import { auditChannel } from '../core/audit.js';

async function main() {
  const args = process.argv.slice(2);
  let channel = config.defaultChannel;
  let refresh = false;
  let max = 50;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--channel' && args[i + 1]) {
      channel = args[i + 1];
      i++;
    } else if (args[i] === '--refresh') {
      refresh = true;
    } else if (args[i] === '--max' && args[i + 1]) {
      max = parseInt(args[i + 1], 10);
      i++;
    }
  }

  if (!channel) {
    console.log('Informe o canal com --channel @handle (ou defina DEFAULT_CHANNEL no .env).');
    process.exit(1);
  }

  console.log(`\n======================================================`);
  console.log(`📊 AUDITORIA DE CONHECIMENTO — YOUSAID`);
  console.log(`Canal: ${channel}`);
  console.log(`======================================================\n`);

  console.log(`Verificando vídeos e comparando com o banco LanceDB...\n`);
  const report = await auditChannel(channel, { refreshChannelList: refresh, maxVideos: max });

  console.log(`📌 RESUMO DO CANAL: "${report.channelTitle}"`);
  console.log(`------------------------------------------------------`);
  console.log(`• Vídeos verificados no YouTube:  ${report.totalDiscovered}`);
  console.log(`• Vídeos indexados com sucesso:   ${report.totalIndexed} (${report.totalChunks} blocos vetoriais)`);
  console.log(`• Vídeos pendentes de indexação:  ${report.totalPending}`);
  console.log(`• Vídeos sem legendas públicas:   ${report.totalNoSubtitles}`);
  console.log(`------------------------------------------------------\n`);

  console.log(`📋 DETALHAMENTO DOS VÍDEOS:\n`);
  report.videos.forEach((v, idx) => {
    let badge = '⏳ PENDENTE';
    if (v.status === 'indexed') {
      badge = `✅ INDEXADO (${v.chunksCount} blocos)`;
    } else if (v.status === 'no_subtitles') {
      badge = '⚠️ SEM LEGENDAS';
    }

    console.log(`[${(idx + 1).toString().padStart(2, '0')}] [${badge}]`);
    console.log(`     "${v.title}"`);
    console.log(`     Link: ${v.url}\n`);
  });

  if (report.totalPending > 0) {
    console.log(`💡 Para indexar os vídeos pendentes, execute:`);
    console.log(`   pnpm run ingest --channel ${channel} --limit ${report.totalDiscovered}\n`);
  } else {
    console.log(`🎉 Todos os vídeos com legendas disponíveis já estão 100% indexados!\n`);
  }
}

main().catch(console.error);
