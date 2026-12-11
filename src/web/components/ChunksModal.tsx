import React, { useState, useEffect } from 'react';
import { ExternalLink, Search, X } from 'lucide-react';
import { IconButton, Modal, Spinner, formatTimestamp } from './ui.js';

interface ChunksModalProps {
  videoId: string;
  videoTitle: string;
  channelHandle: string;
  onClose: () => void;
}

export const ChunksModal: React.FC<ChunksModalProps> = ({ videoId, videoTitle, channelHandle, onClose }) => {
  const [chunks, setChunks] = useState<any[]>([]);
  const [searchTerm, setSearchTerm] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLoading(true);
    fetch(`/api/video/chunks?channel=${encodeURIComponent(channelHandle)}&videoId=${videoId}`)
      .then((res) => res.json())
      .then((data) => setChunks(data.chunks || []))
      .catch(() => setChunks([]))
      .finally(() => setLoading(false));
  }, [videoId, channelHandle]);

  const term = searchTerm.toLowerCase();
  const filteredChunks = chunks.filter((c) => (c.text || '').toLowerCase().includes(term));

  return (
    <Modal onClose={onClose} className="flex max-h-[76vh] max-w-2xl flex-col">
      <div className="flex items-start gap-3 border-b border-line p-4">
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-sm font-medium" title={videoTitle}>
            {videoTitle || 'Blocos do vídeo'}
          </h3>
          <p className="mt-0.5 font-mono text-xs text-fg-4">
            {videoId} · {loading ? '…' : `${chunks.length} blocos`}
          </p>
        </div>
        <a
          href={`https://youtu.be/${videoId}`}
          target="_blank"
          rel="noopener noreferrer"
          title="Abrir no YouTube"
          className="inline-flex size-8 items-center justify-center rounded-lg text-fg-3 transition-colors hover:bg-white/[0.06] hover:text-fg"
        >
          <ExternalLink size={15} />
        </a>
        <IconButton onClick={onClose} title="Fechar (Esc)">
          <X size={16} />
        </IconButton>
      </div>

      {chunks.length > 6 && (
        <label className="flex items-center gap-2 border-b border-line px-4">
          <Search size={14} className="text-fg-4" />
          <input
            autoFocus
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Filtrar blocos…"
            className="h-10 flex-1 bg-transparent text-sm outline-none placeholder:text-fg-4"
          />
          {searchTerm && <span className="text-xs text-fg-4 tabular-nums">{filteredChunks.length}</span>}
        </label>
      )}

      <div className="flex-1 overflow-y-auto">
        {loading ? (
          <div className="flex justify-center py-12 text-fg-3">
            <Spinner />
          </div>
        ) : filteredChunks.length === 0 ? (
          <p className="py-12 text-center text-sm text-fg-3">Nenhum bloco encontrado.</p>
        ) : (
          <ol className="divide-y divide-line">
            {filteredChunks.map((chunk, idx) => (
              <li key={chunk.id || idx} className="flex gap-4 px-4 py-3">
                <a
                  href={`https://youtu.be/${videoId}?t=${chunk.startSeconds}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-12 shrink-0 pt-0.5 font-mono text-xs text-accent tabular-nums hover:underline"
                >
                  {formatTimestamp(chunk.startSeconds)}
                </a>
                <p className="text-sm leading-relaxed text-fg-2">{chunk.text}</p>
              </li>
            ))}
          </ol>
        )}
      </div>
    </Modal>
  );
};
