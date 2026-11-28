import { useEffect, useState, type FormEvent } from 'react';
import type {
  DynamicModelInfo,
  ProviderHealthStatus,
  ProviderId,
  StartMeetingRequest,
  StartMeetingResponse,
} from '@local-agent-desk/shared';
import type { ProviderModelCatalog } from '../../state/desk-types.js';

export interface MeetingPanelProps {
  open: boolean;
  providers: ProviderHealthStatus[];
  modelsByProvider: Record<ProviderId, ProviderModelCatalog>;
  rememberHistory: boolean;
  isBusy: boolean;
  startingMeeting: boolean;
  onClose: () => void;
  onLoadModels: (provider: ProviderId, refresh?: boolean) => Promise<DynamicModelInfo[]>;
  onStartMeeting: (req: StartMeetingRequest) => Promise<StartMeetingResponse | null>;
}

const MEETING_PROVIDER_OPTIONS: Array<{ id: ProviderId; label: string }> = [
  { id: 'agy', label: 'Antigravity 助手' },
  { id: 'codex', label: 'Codex 助手' },
  { id: 'mock', label: '離線練習助手（模擬）' },
];

export function MeetingPanel({
  open,
  providers,
  modelsByProvider,
  rememberHistory,
  isBusy,
  startingMeeting,
  onClose,
  onLoadModels,
  onStartMeeting,
}: MeetingPanelProps) {
  const [topic, setTopic] = useState<string>('');
  const [rounds, setRounds] = useState<number>(2);
  const [noCode, setNoCode] = useState<boolean>(true);
  const [speakerAProvider, setSpeakerAProvider] = useState<ProviderId>('agy');
  const [speakerBProvider, setSpeakerBProvider] = useState<ProviderId>('codex');
  const [speakerAModel, setSpeakerAModel] = useState<string>('');
  const [speakerBModel, setSpeakerBModel] = useState<string>('');

  // 面板開啟時確保兩位參與者的動態模型清單已載入
  useEffect(() => {
    if (!open) return;
    const catA = modelsByProvider[speakerAProvider];
    if (!catA.fetchedAt && !catA.loading && catA.models.length === 0) {
      void onLoadModels(speakerAProvider, false);
    }
    const catB = modelsByProvider[speakerBProvider];
    if (!catB.fetchedAt && !catB.loading && catB.models.length === 0) {
      void onLoadModels(speakerBProvider, false);
    }
  }, [open, speakerAProvider, speakerBProvider, modelsByProvider, onLoadModels]);

  if (!open) {
    return null;
  }

  const catalogA = modelsByProvider[speakerAProvider];
  const catalogB = modelsByProvider[speakerBProvider];

  const getProviderStatusNote = (pid: ProviderId): string | null => {
    if (pid === 'mock') return null;
    const health = providers.find((item) => item.provider === pid);
    if (!health || health.status === 'ready') return null;
    return `${pid === 'agy' ? 'Antigravity' : 'Codex'} 目前尚未就緒（可在「AI 助手狀態」檢查，或先選「離線練習助手」試跑）`;
  };

  const warningA = getProviderStatusNote(speakerAProvider);
  const warningB = getProviderStatusNote(speakerBProvider);

  const handleSwapSpeakers = () => {
    const nextA = speakerBProvider;
    const nextB = speakerAProvider;
    const nextModelA = speakerBModel;
    const nextModelB = speakerAModel;
    setSpeakerAProvider(nextA);
    setSpeakerBProvider(nextB);
    setSpeakerAModel(nextModelA);
    setSpeakerBModel(nextModelB);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = topic.trim();
    if (!trimmed || isBusy || startingMeeting) {
      return;
    }
    const res = await onStartMeeting({
      topic: trimmed,
      rounds,
      noCode,
      includeHistory: rememberHistory,
      speakerA: {
        provider: speakerAProvider,
        modelId: speakerAModel.trim() ? speakerAModel.trim() : null,
      },
      speakerB: {
        provider: speakerBProvider,
        modelId: speakerBModel.trim() ? speakerBModel.trim() : null,
      },
    });
    if (res) {
      setTopic('');
      onClose();
    }
  };

  return (
    <section className="lad-meeting-panel" aria-label="雙 AI 會議室設定">
      <div className="lad-meeting-panel-inner">
        <div className="lad-meeting-panel-head">
          <div className="lad-meeting-panel-title-wrap">
            <h3 className="lad-meeting-panel-title">雙 AI 釐清會議室</h3>
            <span className="lad-badge lad-badge-info">🔒 強制唯讀・不改檔案</span>
            {noCode && <span className="lad-badge lad-badge-ok">不輸出程式碼</span>}
          </div>
          <button
            type="button"
            className="lad-btn lad-btn-ghost lad-chat-btn-sm"
            onClick={onClose}
          >
            收起
          </button>
        </div>

        <p className="lad-meeting-panel-desc">
          讓兩位 AI 助手針對同一議題輪流「提案 ➜ 批判審查 ➜ 修正收斂 ➜ 產出共識」，專注釐清需求與風險；會後再由你決定交給哪一位落地實作。
        </p>

        <form className="lad-meeting-form" onSubmit={(e) => void handleSubmit(e)}>
          <div className="lad-meeting-speakers-grid">
            <div className="lad-meeting-speaker-box">
              <label className="lad-meeting-label" htmlFor="lad-meeting-speaker-a">
                先發言（提案與釐清）
              </label>
              <div className="lad-meeting-speaker-row">
                <select
                  id="lad-meeting-speaker-a"
                  className="lad-select lad-model-select-sm"
                  value={speakerAProvider}
                  onChange={(e) => {
                    setSpeakerAProvider(e.target.value as ProviderId);
                    setSpeakerAModel('');
                  }}
                  disabled={isBusy || startingMeeting}
                >
                  {MEETING_PROVIDER_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="先發言者模型"
                  className="lad-select lad-model-select-sm"
                  value={speakerAModel}
                  onChange={(e) => setSpeakerAModel(e.target.value)}
                  disabled={isBusy || startingMeeting || catalogA.loading}
                >
                  <option value="">自動預設模型</option>
                  {catalogA.models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.displayName}
                      {m.isDefault ? '（預設）' : ''}
                    </option>
                  ))}
                </select>
              </div>
              {warningA && <div className="lad-meeting-warn">{warningA}</div>}
            </div>

            <div className="lad-meeting-swap-wrap">
              <button
                type="button"
                className="lad-btn lad-btn-ghost lad-chat-btn-sm"
                onClick={handleSwapSpeakers}
                disabled={isBusy || startingMeeting}
                title="對調先後發言順序"
              >
                ⇄ 對調
              </button>
            </div>

            <div className="lad-meeting-speaker-box">
              <label className="lad-meeting-label" htmlFor="lad-meeting-speaker-b">
                後發言（審查與收斂結論）
              </label>
              <div className="lad-meeting-speaker-row">
                <select
                  id="lad-meeting-speaker-b"
                  className="lad-select lad-model-select-sm"
                  value={speakerBProvider}
                  onChange={(e) => {
                    setSpeakerBProvider(e.target.value as ProviderId);
                    setSpeakerBModel('');
                  }}
                  disabled={isBusy || startingMeeting}
                >
                  {MEETING_PROVIDER_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="後發言者模型"
                  className="lad-select lad-model-select-sm"
                  value={speakerBModel}
                  onChange={(e) => setSpeakerBModel(e.target.value)}
                  disabled={isBusy || startingMeeting || catalogB.loading}
                >
                  <option value="">自動預設模型</option>
                  {catalogB.models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.displayName}
                      {m.isDefault ? '（預設）' : ''}
                    </option>
                  ))}
                </select>
              </div>
              {warningB && <div className="lad-meeting-warn">{warningB}</div>}
            </div>
          </div>

          <div className="lad-meeting-topic-row">
            <label className="lad-sr-only" htmlFor="lad-meeting-topic">
              會議討論議題
            </label>
            <textarea
              id="lad-meeting-topic"
              className="lad-meeting-textarea"
              rows={2}
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              placeholder="輸入想釐清的議題（例如：這個功能該採哪種資料結構與權限邊界？有哪些隱藏風險要先處理？）"
              disabled={isBusy || startingMeeting}
            />
          </div>

          <div className="lad-meeting-footer">
            <div className="lad-meeting-options">
              <label className="lad-meeting-rounds-label" htmlFor="lad-meeting-rounds">
                <span>討論輪數</span>
                <select
                  id="lad-meeting-rounds"
                  className="lad-select lad-model-select-sm"
                  value={rounds}
                  onChange={(e) => setRounds(Number(e.target.value))}
                  disabled={isBusy || startingMeeting}
                >
                  <option value={1}>1 輪（共 2 次發言）</option>
                  <option value={2}>2 輪（共 4 次發言，建議）</option>
                  <option value={3}>3 輪（共 6 次發言）</option>
                </select>
              </label>

              <label className="lad-chat-handoff-check" htmlFor="lad-meeting-no-code">
                <input
                  id="lad-meeting-no-code"
                  type="checkbox"
                  checked={noCode}
                  onChange={(e) => setNoCode(e.target.checked)}
                  disabled={isBusy || startingMeeting}
                />
                <span>嚴禁輸出程式碼（純條列釐清需求與風險，節省字元）</span>
              </label>
            </div>

            <button
              type="submit"
              className="lad-btn lad-btn-primary lad-chat-btn-sm"
              disabled={isBusy || startingMeeting || topic.trim().length === 0}
            >
              {startingMeeting ? '開會啟動中…' : '開始雙 AI 會議'}
            </button>
          </div>
        </form>
      </div>
    </section>
  );
}
