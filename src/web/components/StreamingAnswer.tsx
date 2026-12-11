import React, { useState } from 'react';
import { Copy, Check } from 'lucide-react';

interface StreamingAnswerProps {
  answer: string;
  isStreaming: boolean;
  onTimestampClick: (videoId: string, seconds: number) => void;
}

export const StreamingAnswer: React.FC<StreamingAnswerProps> = ({
  answer,
  isStreaming,
  onTimestampClick
}) => {
  const [copied, setCopied] = useState(false);

  const formatText = (text: string) => {
    let safe = text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

    safe = safe.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
    safe = safe.replace(/\*(.*?)\*/g, '<em>$1</em>');
    safe = safe.replace(/`([^`]+)`/g, '<code>$1</code>');

    const linkRegex = /\[(.*?)\]\((https?:\/\/[^\s\)]+)\)/g;
    safe = safe.replace(linkRegex, (_match, label, url) => {
      let videoId = '';
      let seconds = 0;

      const youtuBeMatch = url.match(/youtu\.be\/([a-zA-Z0-9_-]+)(?:\?t=(\d+))?/);
      if (youtuBeMatch) {
        videoId = youtuBeMatch[1];
        seconds = youtuBeMatch[2] ? parseInt(youtuBeMatch[2], 10) : 0;
      } else {
        const ytWatchMatch = url.match(/[?&]v=([a-zA-Z0-9_-]+)/);
        if (ytWatchMatch) {
          videoId = ytWatchMatch[1];
          const timeMatch = url.match(/[?&]t=(\d+)/);
          seconds = timeMatch ? parseInt(timeMatch[1], 10) : 0;
        }
      }

      if (videoId) {
        return `<a href="${url}" target="_blank" rel="noopener noreferrer" data-video-id="${videoId}" data-seconds="${seconds}" class="ts-link" title="${label.replace(/"/g, '&quot;')}"><svg width="8" height="8" viewBox="0 0 8 8" fill="currentColor" aria-hidden="true"><path d="M1.5 1v6L7 4z"/></svg><span class="ts-label">${label}</span></a>`;
      }
      return `<a href="${url}" target="_blank" rel="noopener noreferrer" class="std-link">${label}</a>`;
    });

    const lines = safe.split('\n');
    const result: string[] = [];
    let inList = false;
    let listType: 'ul' | 'ol' = 'ul';

    for (const rawLine of lines) {
      const line = rawLine.trim();

      if (!line) {
        if (inList) {
          result.push(listType === 'ul' ? '</ul>' : '</ol>');
          inList = false;
        }
        continue;
      }

      const ulMatch = line.match(/^[-*]\s+(.*)$/);
      const olMatch = line.match(/^(\d+)\.\s+(.*)$/);

      if (ulMatch) {
        if (!inList || listType !== 'ul') {
          if (inList) result.push(listType === 'ul' ? '</ul>' : '</ol>');
          result.push('<ul>');
          inList = true;
          listType = 'ul';
        }
        result.push(`<li>${ulMatch[1]}</li>`);
      } else if (olMatch) {
        if (!inList || listType !== 'ol') {
          if (inList) result.push(listType === 'ul' ? '</ul>' : '</ol>');
          result.push('<ol>');
          inList = true;
          listType = 'ol';
        }
        result.push(`<li>${olMatch[2]}</li>`);
      } else {
        if (inList) {
          result.push(listType === 'ul' ? '</ul>' : '</ol>');
          inList = false;
        }
        result.push(`<p>${line}</p>`);
      }
    }

    if (inList) {
      result.push(listType === 'ul' ? '</ul>' : '</ol>');
    }

    return result.join('');
  };

  const handleContainerClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = (e.target as HTMLElement).closest('.ts-link');
    if (target) {
      e.preventDefault();
      const videoId = target.getAttribute('data-video-id');
      const seconds = parseInt(target.getAttribute('data-seconds') || '0', 10);
      if (videoId) {
        onTimestampClick(videoId, seconds);
      }
    }
  };

  const handleCopy = () => {
    navigator.clipboard.writeText(answer);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <section className="group relative">
      <div
        className="prose-answer text-[15px] leading-7 text-fg-2 [&_p]:text-fg-2"
        onClick={handleContainerClick}
      >
        <div dangerouslySetInnerHTML={{ __html: formatText(answer) }} />
        {isStreaming && <span className="ml-0.5 inline-block h-4 w-[2px] translate-y-0.5 animate-pulse bg-fg" />}
      </div>

      {!isStreaming && answer && (
        <div className="mt-4 flex opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2 py-1 text-xs text-fg-3 transition-colors hover:bg-white/[0.06] hover:text-fg"
          >
            {copied ? <Check size={13} className="text-ok" /> : <Copy size={13} />}
            {copied ? 'Copiado' : 'Copiar'}
          </button>
        </div>
      )}
    </section>
  );
};
