import { config } from '../config.js';
import { ragService } from '../core/rag.js';

async function main() {
  const args = process.argv.slice(2);
  const channelFlag = args.indexOf('--channel');
  const channel = channelFlag >= 0 ? args[channelFlag + 1] : config.defaultChannel;
  const question = args.filter((a, i) => !a.startsWith('--') && (channelFlag < 0 || i !== channelFlag + 1)).join(' ');

  if (!question || !channel) {
    console.log('Uso: pnpm run query --channel @handle "sua pergunta aqui"');
    process.exit(1);
  }

  console.log(`\n🔍 Pergunta: "${question}"`);
  console.log(`📺 Canal: ${channel}\n`);
  console.log('Consultando base vetorial e gerando resposta com Gemini...\n');

  try {
    const result = await ragService.answerQuestion(channel, question);

    console.log('----------------------------------------------------');
    console.log('🤖 RESPOSTA:');
    console.log('----------------------------------------------------');
    console.log(result.answer);
    console.log('----------------------------------------------------\n');

    if (result.sources.length > 0) {
      console.log('📚 FONTES CITADAS:');
      result.sources.forEach((src, i) => {
        console.log(
          `[${i + 1}] "${src.videoTitle}" (${Math.floor(src.startSeconds / 60)}m${src.startSeconds % 60}s) -> ${src.url}`
        );
      });
      console.log('');
    }
  } catch (err) {
    console.error('❌ Erro na consulta:', (err as Error).message);
  }
}

main().catch(console.error);
