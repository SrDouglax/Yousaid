import { RawTranscriptSegment, KnowledgeChunk, VideoMetadata } from '../types.js';

export interface ChunkOptions {
  minWordsPerChunk?: number;
  maxWordsPerChunk?: number;
  overlapSegments?: number;
}

export function chunkTranscript(
  video: VideoMetadata,
  channelHandle: string,
  segments: RawTranscriptSegment[],
  options: ChunkOptions = {}
): KnowledgeChunk[] {
  const minWords = options.minWordsPerChunk ?? 60;
  const maxWords = options.maxWordsPerChunk ?? 200;
  const overlap = options.overlapSegments ?? 2;

  if (!segments || segments.length === 0) {
    return [];
  }

  const chunks: KnowledgeChunk[] = [];
  let currentWords: string[] = [];
  let chunkStartIndex = 0;
  let chunkStartMs = segments[0].startMs;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const segText = seg.text.replace(/[\n\r]+/g, ' ').trim();
    if (!segText) continue;

    const words = segText.split(/\s+/).filter(Boolean);
    currentWords.push(...words);

    const isLast = i === segments.length - 1;
    const reachedWordLimit = currentWords.length >= maxWords;

    if (reachedWordLimit || isLast) {
      if (currentWords.length >= minWords || isLast) {
        const lastSeg = segments[i];
        const startSec = Math.max(0, Math.floor(chunkStartMs / 1000));
        const endSec = Math.max(startSec, Math.floor((lastSeg.startMs + lastSeg.durationMs) / 1000));

        chunks.push({
          id: `${video.id}_${startSec}`,
          text: currentWords.join(' '),
          videoId: video.id,
          videoTitle: video.title,
          channelHandle,
          startSeconds: startSec,
          endSeconds: endSec,
          url: `https://youtu.be/${video.id}?t=${startSec}`,
          publishedAt: video.publishedAt,
          viewsText: video.viewsText,
          timeAgoText: video.timeAgoText
        });

        const nextStartIndex = Math.max(chunkStartIndex + 1, i - overlap + 1);
        if (nextStartIndex < segments.length && !isLast) {
          chunkStartIndex = nextStartIndex;
          chunkStartMs = segments[nextStartIndex].startMs;
          const overlapWords: string[] = [];
          for (let j = nextStartIndex; j <= i; j++) {
            const overlapSegText = segments[j].text.replace(/[\n\r]+/g, ' ').trim();
            overlapWords.push(...overlapSegText.split(/\s+/).filter(Boolean));
          }
          currentWords = overlapWords;
        } else {
          currentWords = [];
          if (i + 1 < segments.length) {
            chunkStartIndex = i + 1;
            chunkStartMs = segments[i + 1].startMs;
          }
        }
      }
    }
  }

  return chunks;
}
