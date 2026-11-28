import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import type { Attachment, Thread, Turn } from '@local-agent-desk/shared';

export interface PromptComposerProps {
  thread: Thread;
  selectedModelId: string;
  startingTurn: boolean;
  isBusyTurn: boolean;
  terminalOpen: boolean;
  terminalLineCount: number;
  draftInjectRequest?: { id: number; text: string; hint?: string } | null;
  onToggleTerminal: () => void;
  onAbortThread: () => Promise<boolean>;
  onStartTurn: (
    prompt: string,
    options?: { attachments?: Attachment[]; modelId?: string | null },
  ) => Promise<Turn | null>;
}

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_INLINE_TEXT_BYTES = 512 * 1024;

function createAttachmentId(): string {
  return `att_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function isLikelyTextFile(file: File): boolean {
  if (file.type.startsWith('text/')) return true;
  if (
    file.type === 'application/json' ||
    file.type === 'application/javascript' ||
    file.type === 'application/typescript' ||
    file.type === 'application/xml'
  ) {
    return true;
  }
  return /\.(ts|tsx|js|jsx|mjs|cjs|json|md|txt|css|html|yml|yaml|toml|xml|csv|ps1|bat|sh|py|rs|go|cs|sql)$/i.test(
    file.name,
  );
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error(`無法讀取檔案「${file.name}」`));
    reader.readAsDataURL(file);
  });
}

function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      resolve(typeof reader.result === 'string' ? reader.result : '');
    };
    reader.onerror = () => reject(new Error(`無法讀取文字檔案「${file.name}」`));
    reader.readAsText(file);
  });
}

function normalizeRelativePath(raw: string): { normalized?: string; error?: string } {
  const cleaned = raw.trim().replace(/^@+/, '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleaned) {
    return { error: '請輸入資料夾內的相對路徑（例如 src/App.tsx）。' };
  }
  if (/^[a-zA-Z]:/.test(cleaned) || cleaned.startsWith('/')) {
    return { error: '只能標記目前資料夾內的檔案相對路徑，不支援電腦絕對路徑。' };
  }
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.some((seg) => seg === '..')) {
    return { error: '基於安全限制，不能標記資料夾外層（..）的檔案。' };
  }
  return { normalized: parts.join('/') };
}

function extractInlineAtFilePaths(text: string): string[] {
  const regex = /(?:^|\s)@([A-Za-z0-9_.-]+(?:[\\/][A-Za-z0-9_.-]+)*)/g;
  const found = new Set<string>();
  let match = regex.exec(text);
  while (match !== null) {
    const candidate = match[1];
    if (candidate.includes('/') || candidate.includes('\\') || /\.[A-Za-z0-9]{1,8}$/.test(candidate)) {
      const { normalized } = normalizeRelativePath(candidate);
      if (normalized) {
        found.add(normalized);
      }
    }
    match = regex.exec(text);
  }
  return Array.from(found);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function PromptComposer({
  thread,
  selectedModelId,
  startingTurn,
  isBusyTurn,
  terminalOpen,
  terminalLineCount,
  draftInjectRequest,
  onToggleTerminal,
  onAbortThread,
  onStartTurn,
}: PromptComposerProps) {
  const [prompt, setPrompt] = useState('');
  const [injectedHint, setInjectedHint] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [atFilePath, setAtFilePath] = useState('');
  const [showAtFileBar, setShowAtFileBar] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [aborting, setAborting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!draftInjectRequest) return;
    setPrompt(draftInjectRequest.text);
    setInjectedHint(draftInjectRequest.hint ?? null);
    setLocalError(null);
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.selectionStart = el.value.length;
        el.selectionEnd = el.value.length;
        el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    });
  }, [draftInjectRequest]);

  const inlineDetectedPaths = useMemo(() => {
    const attachedSet = new Set(
      attachments.map((item) => item.relativePath).filter((p): p is string => Boolean(p)),
    );
    return extractInlineAtFilePaths(prompt).filter((p) => !attachedSet.has(p));
  }, [prompt, attachments]);

  const addFilesAsAttachments = async (files: File[]) => {
    if (files.length === 0) return;
    setLocalError(null);
    const nextList: Attachment[] = [];

    for (const file of files) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        setLocalError(`檔案「${file.name}」超過 10 MB 上限，已略過附加。`);
        continue;
      }
      try {
        if (file.type.startsWith('image/')) {
          const dataBase64 = await readFileAsBase64(file);
          nextList.push({
            id: createAttachmentId(),
            kind: 'image',
            name: file.name || `截圖-${Date.now()}.png`,
            mimeType: file.type || 'image/png',
            sizeBytes: file.size,
            dataBase64,
          });
        } else if (isLikelyTextFile(file) && file.size <= MAX_INLINE_TEXT_BYTES) {
          const textContent = await readFileAsText(file);
          nextList.push({
            id: createAttachmentId(),
            kind: 'file',
            name: file.name,
            mimeType: file.type || 'text/plain',
            sizeBytes: file.size,
            textContent,
          });
        } else {
          const dataBase64 = await readFileAsBase64(file);
          nextList.push({
            id: createAttachmentId(),
            kind: 'file',
            name: file.name,
            mimeType: file.type || 'application/octet-stream',
            sizeBytes: file.size,
            dataBase64,
          });
        }
      } catch (err) {
        setLocalError(err instanceof Error ? err.message : `無法讀取「${file.name}」`);
      }
    }

    if (nextList.length > 0) {
      setAttachments((prev) => [...prev, ...nextList]);
    }
  };

  const attachRelativePath = (rawPath: string) => {
    const { normalized, error } = normalizeRelativePath(rawPath);
    if (error || !normalized) {
      setLocalError(error ?? '無效的檔案路徑。');
      return false;
    }
    if (attachments.some((item) => item.relativePath === normalized)) {
      setLocalError(`已經加入 @${normalized} 了。`);
      return false;
    }
    setLocalError(null);
    const baseName = normalized.split('/').pop() ?? normalized;
    setAttachments((prev) => [
      ...prev,
      {
        id: createAttachmentId(),
        kind: 'file',
        name: baseName,
        mimeType: 'text/plain',
        sizeBytes: 0,
        relativePath: normalized,
      },
    ]);
    return true;
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = event.clipboardData?.items;
    if (!items) return;
    const imageFiles: File[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item && item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) {
          const named =
            file.name && file.name !== 'image.png'
              ? file
              : new File(
                  [file],
                  `貼上截圖-${new Date().toTimeString().slice(0, 8).replace(/:/g, '')}.png`,
                  { type: file.type || 'image/png' },
                );
          imageFiles.push(named);
        }
      }
    }
    if (imageFiles.length > 0) {
      event.preventDefault();
      void addFilesAsAttachments(imageFiles);
    }
  };

  const handleDragOver = (event: DragEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isDragging) setIsDragging(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setIsDragging(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLFormElement>) => {
    event.preventDefault();
    setIsDragging(false);
    const files = Array.from(event.dataTransfer.files);
    if (files.length > 0) {
      void addFilesAsAttachments(files);
    }
  };

  const handleFilePickerChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files ? Array.from(event.target.files) : [];
    if (files.length > 0) {
      void addFilesAsAttachments(files);
    }
    event.target.value = '';
  };

  const handleAddAtFileClick = () => {
    if (attachRelativePath(atFilePath)) {
      setAtFilePath('');
    }
  };

  const submitPrompt = async () => {
    const trimmed = prompt.trim();
    if (!trimmed) {
      setLocalError('請先輸入想交代給助手的內容。');
      return;
    }
    if (isBusyTurn || startingTurn) return;
    setLocalError(null);

    const createdTurn = await onStartTurn(trimmed, {
      attachments: attachments.length > 0 ? attachments : undefined,
      modelId: selectedModelId.trim() ? selectedModelId.trim() : null,
    });

    // 失敗時完整保留使用者輸入草稿與附件
    if (createdTurn) {
      setPrompt('');
      setInjectedHint(null);
      setAttachments([]);
    }
  };

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitPrompt();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      void submitPrompt();
    }
  };

  const handleAbortClick = async () => {
    setAborting(true);
    try {
      await onAbortThread();
    } finally {
      setAborting(false);
    }
  };

  return (
    <form
      className={`lad-composer-box ${isDragging ? 'lad-composer-dragging' : ''}`}
      onSubmit={handleFormSubmit}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      aria-label="對話輸入區"
    >
      <label className="lad-sr-only" htmlFor="lad-prompt-textarea">
        跟助手說你想做什麼
      </label>

      {showAtFileBar && (
        <div className="lad-atfile-form">
          <label htmlFor="lad-atfile-input">標記資料夾內檔案</label>
          <input
            id="lad-atfile-input"
            className="lad-input lad-mono lad-atfile-input"
            type="text"
            value={atFilePath}
            onChange={(e) => setAtFilePath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleAddAtFileClick();
              }
            }}
            placeholder="輸入相對路徑，例如 src/App.tsx"
            autoComplete="off"
          />
          <button
            type="button"
            className="lad-btn lad-chat-btn-sm"
            onClick={handleAddAtFileClick}
          >
            加入標記
          </button>
        </div>
      )}

      {inlineDetectedPaths.length > 0 && (
        <div className="lad-mention-bar">
          <span>偵測到檔案路徑：</span>
          {inlineDetectedPaths.map((relPath) => (
            <button
              key={relPath}
              type="button"
              className="lad-btn lad-chat-btn-sm lad-mono"
              onClick={() => attachRelativePath(relPath)}
            >
              + 附加 @{relPath}
            </button>
          ))}
        </div>
      )}

      {attachments.length > 0 && (
        <div className="lad-att-strip" aria-label="已附加檔案">
          {attachments.map((att) => {
            const thumbSrc =
              att.kind === 'image' && att.dataBase64
                ? `data:${att.mimeType || 'image/png'};base64,${att.dataBase64}`
                : null;
            return (
              <span key={att.id} className="lad-att-chip">
                {thumbSrc && <img className="lad-att-thumb" src={thumbSrc} alt={att.name} />}
                <span className={att.relativePath ? 'lad-mono' : undefined}>
                  {att.relativePath ? `@${att.relativePath}` : att.name}
                </span>
                {att.sizeBytes > 0 && (
                  <span className="lad-help">({formatBytes(att.sizeBytes)})</span>
                )}
                <button
                  type="button"
                  className="lad-btn lad-btn-ghost lad-att-remove"
                  onClick={() =>
                    setAttachments((prev) => prev.filter((item) => item.id !== att.id))
                  }
                  aria-label={`移除附件 ${att.relativePath ?? att.name}`}
                >
                  移除
                </button>
              </span>
            );
          })}
        </div>
      )}

      {injectedHint && (
        <div className="lad-composer-injected-bar" role="status">
          <span>{injectedHint}</span>
          <button
            type="button"
            className="lad-btn lad-btn-ghost lad-chat-btn-sm"
            onClick={() => setInjectedHint(null)}
          >
            知道了
          </button>
        </div>
      )}

      <textarea
        ref={textareaRef}
        id="lad-prompt-textarea"
        className="lad-composer-textarea"
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        onPaste={handlePaste}
        onKeyDown={handleKeyDown}
        aria-label="跟助手說你想做什麼"
        placeholder="跟助手說你想做什麼…（Ctrl+Enter 傳送，支援直接貼上截圖）"
      />

      {localError && (
        <div className="lad-composer-error" role="alert">
          {localError}
        </div>
      )}

      <div className="lad-composer-toolbar">
        <div className="lad-composer-tools-left">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="lad-sr-only"
            onChange={handleFilePickerChange}
            aria-label="選擇要附加的檔案或圖片"
          />
          <button
            type="button"
            className="lad-btn lad-btn-ghost lad-chat-btn-sm"
            onClick={() => fileInputRef.current?.click()}
          >
            附加檔案
          </button>
          <button
            type="button"
            className={`lad-btn lad-btn-ghost lad-chat-btn-sm ${showAtFileBar ? 'lad-tab-active' : ''}`}
            onClick={() => setShowAtFileBar((prev) => !prev)}
            aria-expanded={showAtFileBar}
          >
            標記檔案 (@)
          </button>
          <button
            type="button"
            className={`lad-btn lad-btn-ghost lad-chat-btn-sm ${terminalOpen ? 'lad-tab-active' : ''}`}
            onClick={onToggleTerminal}
            aria-expanded={terminalOpen}
          >
            終端畫面
            {terminalLineCount > 0 && <span className="lad-count-pill">{terminalLineCount}</span>}
          </button>
        </div>

        <div className="lad-composer-tools-right">
          {isBusyTurn && thread.status === 'awaiting-approval' && (
            <span className="lad-help">請先在上方卡片決定是否同意</span>
          )}

          {isBusyTurn ? (
            <button
              type="button"
              className="lad-btn lad-btn-danger lad-btn-pill"
              onClick={() => void handleAbortClick()}
              disabled={aborting}
            >
              {aborting ? '停止中…' : '停止'}
            </button>
          ) : (
            <button
              type="submit"
              className="lad-btn lad-btn-primary lad-btn-pill"
              disabled={startingTurn}
            >
              {startingTurn ? '傳送中…' : '傳送'}
            </button>
          )}
        </div>
      </div>
    </form>
  );
}
