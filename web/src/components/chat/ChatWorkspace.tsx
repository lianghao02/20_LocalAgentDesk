import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProjectWhitelistEntry, ProviderId, Thread } from '@local-agent-desk/shared';
import type { DeskActions, DeskState } from '../../state/desk-types.js';
import { ChatControlBar } from './ChatControlBar.js';
import { ChatTimeline } from './ChatTimeline.js';
import { MeetingPanel } from './MeetingPanel.js';
import { TerminalDrawer } from './TerminalDrawer.js';
import { PromptComposer } from './PromptComposer.js';
import './chat.css';

export interface ChatWorkspaceProps {
  state: DeskState;
  actions: DeskActions;
  selectedProject?: ProjectWhitelistEntry | null;
  selectedThread?: Thread | null;
}

/**
 * LocalAgentDesk 中央對話空間（通訊軟體風格）：
 * 極簡頂部列 ＋ 置中對話氣泡流（內嵌互動確認卡片）＋ 按需展開終端畫面 ＋ 現代圓角輸入框。
 */
export function ChatWorkspace({
  state,
  actions,
  selectedProject,
  selectedThread,
}: ChatWorkspaceProps) {
  const activeProject =
    selectedProject !== undefined
      ? selectedProject
      : (state.projects.find((item) => item.id === state.selectedProjectId) ?? null);

  const activeThread =
    selectedThread !== undefined
      ? selectedThread
      : (state.threads.find((item) => item.id === state.selectedThreadId) ?? null);

  const [selectedModelId, setSelectedModelId] = useState<string>(activeThread?.modelId ?? '');
  const [rememberHistory, setRememberHistory] = useState<boolean>(true);
  const [meetingOpen, setMeetingOpen] = useState<boolean>(false);
  const [draftInjectRequest, setDraftInjectRequest] = useState<{
    id: number;
    text: string;
    hint?: string;
  } | null>(null);
  const modelByProviderRef = useRef<Partial<Record<ProviderId, string>>>({});

  useEffect(() => {
    if (!activeThread) {
      setSelectedModelId('');
      return;
    }
    const nextModel =
      activeThread.modelId ?? modelByProviderRef.current[activeThread.provider] ?? '';
    setSelectedModelId(nextModel);
  }, [activeThread?.id, activeThread?.provider, activeThread?.modelId]);

  const handleSelectedModelChange = (nextModelId: string) => {
    setSelectedModelId(nextModelId);
    if (activeThread) {
      modelByProviderRef.current[activeThread.provider] = nextModelId;
    }
  };

  const currentThreadPendingApprovals = useMemo(
    () =>
      activeThread
        ? state.pendingApprovals.filter(
            (item) => item.status === 'pending' && item.threadId === activeThread.id,
          )
        : [],
    [state.pendingApprovals, activeThread],
  );

  const threadTerminalCount = useMemo(
    () =>
      activeThread
        ? state.terminalLines.filter((line) => line.threadId === activeThread.id).length
        : state.terminalLines.length,
    [state.terminalLines, activeThread],
  );

  if (!activeThread) {
    return (
      <div className="lad-chat-root">
        <div className="lad-chat-empty-screen">
          <div className="lad-chat-empty-card">
            <h2>準備好開始對話了嗎？</h2>
            {activeProject ? (
              <p>
                目前已選取資料夾「<strong>{activeProject.name}</strong>」。
                點選左側「+ 開新對話」或挑選一段先前的對話紀錄，就能立刻跟本機 AI 助手開始協作。
              </p>
            ) : (
              <p>
                請先點左側「+ 新增資料夾」授權你想處理的電腦資料夾，再點「+ 開新對話」即可開始。
              </p>
            )}
            <div className="lad-help">
              放心使用：所有改檔與執行指令前都會先徵求你的同意，並自動留下可一鍵復原的存檔點。
            </div>
          </div>
        </div>
      </div>
    );
  }

  const isBusyTurn =
    activeThread.status === 'running' ||
    activeThread.status === 'awaiting-approval' ||
    state.streamingDraft !== null;

  const handleQuickPrompt = (promptText: string) => {
    if (isBusyTurn || state.busy.startingTurn) return;
    void actions.startTurn(promptText, {
      modelId: selectedModelId.trim() ? selectedModelId.trim() : null,
      includeHistory: rememberHistory,
    });
  };

  return (
    <div className="lad-chat-root">
      <ChatControlBar
        thread={activeThread}
        providers={state.providers}
        turnCount={state.turns.length}
        diffCount={state.diffFiles.length}
        checkpointCount={state.checkpoints.length}
        isStreaming={state.streamingDraft !== null}
        meetingOpen={meetingOpen}
        onToggleMeeting={() => setMeetingOpen((prev) => !prev)}
        rememberHistory={rememberHistory}
        onRememberHistoryChange={setRememberHistory}
        modelsByProvider={state.modelsByProvider}
        selectedModelId={selectedModelId}
        onSelectedModelChange={handleSelectedModelChange}
        onLoadModels={(provider, refresh) => actions.loadModels(provider, refresh)}
        onSwitchProvider={(threadId, provider, options) =>
          actions.switchThreadProvider(threadId, provider, {
            ...options,
            modelId:
              options?.modelId !== undefined
                ? options.modelId
                : (modelByProviderRef.current[provider] ?? null),
          })
        }
        onUpdateApprovalMode={(threadId, mode) => actions.updateApprovalMode(threadId, mode)}
        onOpenRightDrawer={(tab) => actions.openRightDrawer(tab)}
        onAbortThread={() => actions.abortActiveThread()}
      />

      <MeetingPanel
        open={meetingOpen}
        providers={state.providers}
        modelsByProvider={state.modelsByProvider}
        rememberHistory={rememberHistory}
        isBusy={isBusyTurn}
        startingMeeting={state.busy.startingMeeting}
        onClose={() => setMeetingOpen(false)}
        onLoadModels={(provider, refresh) => actions.loadModels(provider, refresh)}
        onStartMeeting={(req) => actions.startMeeting(req)}
      />

      <ChatTimeline
        thread={activeThread}
        turns={state.turns}
        streamEvents={state.streamEvents}
        streamingDraft={state.streamingDraft}
        checkpoints={state.checkpoints}
        currentThreadPendingApprovals={currentThreadPendingApprovals}
        resolvingApprovalId={state.busy.resolvingApprovalId}
        startingTurn={state.busy.startingTurn}
        isBusyTurn={isBusyTurn}
        onQuickPrompt={handleQuickPrompt}
        onOpenCheckpoints={() => actions.openRightDrawer('checkpoints')}
        onAdoptConsensusBrief={(provider, executionBrief) => {
          void actions.switchThreadProvider(activeThread.id, provider, {
            modelId: modelByProviderRef.current[provider] ?? null,
            injectHandoff: false,
          });
          const label = provider === 'agy' ? 'Antigravity 助手' : 'Codex 助手';
          setDraftInjectRequest({
            id: Date.now(),
            text: executionBrief,
            hint: `已切為 ${label} 並自動帶入會議交辦單；可先補充拍板決定或微調，再按「傳送」開始執行（改檔前皆會先徵求核准）。`,
          });
        }}
        onResolveApproval={(requestId, decision, options) =>
          actions.resolveApproval(requestId, decision, options)
        }
      />

      <div className="lad-composer-wrap">
        <TerminalDrawer
          lines={state.terminalLines}
          selectedThreadId={activeThread.id}
          open={state.terminalDrawerOpen}
          onClose={() => actions.setTerminalDrawerOpen(false)}
          onClear={actions.clearTerminalOutput}
        />

        <PromptComposer
          thread={activeThread}
          selectedModelId={selectedModelId}
          startingTurn={state.busy.startingTurn}
          isBusyTurn={isBusyTurn}
          terminalOpen={state.terminalDrawerOpen}
          terminalLineCount={threadTerminalCount}
          draftInjectRequest={draftInjectRequest}
          onToggleTerminal={actions.toggleTerminalDrawer}
          onAbortThread={() => actions.abortActiveThread()}
          onStartTurn={(promptText, options) =>
            actions.startTurn(promptText, { ...options, includeHistory: rememberHistory })
          }
        />
      </div>
    </div>
  );
}
