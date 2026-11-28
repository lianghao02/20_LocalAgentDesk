import type { ProjectWhitelistEntry, Thread } from '@local-agent-desk/shared';
import type { DeskActions, DeskState } from '../../state/desk-types.js';
import { ProjectSection } from './ProjectSection.js';
import { ThreadSection } from './ThreadSection.js';
import './sidebar.css';

export interface SidebarPanelProps {
  state: DeskState;
  actions: DeskActions;
  selectedProject?: ProjectWhitelistEntry | null;
  selectedThread?: Thread | null;
}

/**
 * LocalAgentDesk 左側清單欄（通訊軟體風格）：
 * 上方為精簡「我的資料夾」，下方為乾淨「對話紀錄」聊天室清單。
 * AI 助手診斷已移至頂部「AI 助手狀態」彈窗，不重複佔據左欄版面。
 */
export function SidebarPanel({
  state,
  actions,
  selectedProject,
}: SidebarPanelProps) {
  const activeProject =
    selectedProject !== undefined
      ? selectedProject
      : (state.projects.find((item) => item.id === state.selectedProjectId) ?? null);

  const selectedProjectGitStatus = activeProject
    ? state.projectGitStatusById[activeProject.id]
    : undefined;

  return (
    <div className="lad-sb-root">
      <div className="lad-sb-scroll">
        <ProjectSection
          projects={state.projects}
          selectedProjectId={state.selectedProjectId}
          projectGitStatusById={state.projectGitStatusById}
          worktreesByProjectId={state.worktreesByProjectId}
          addingProject={state.busy.addingProject}
          onSelectProject={(projectId) => actions.selectProject(projectId)}
          onAddProject={(rootPath, name, notes) => actions.addProject(rootPath, name, notes)}
          onRemoveProject={(projectId) => actions.removeProject(projectId)}
          onRefreshProjectGitStatus={(projectId) => actions.refreshProjectGitStatus(projectId)}
          onCreateWorktree={(projectId) => actions.createWorktree(projectId)}
          onRemoveWorktree={(projectId, worktreeId, force) =>
            actions.removeWorktree(projectId, worktreeId, force)
          }
          onCleanupOrphanWorktrees={(projectId) => actions.cleanupOrphanWorktrees(projectId)}
        />

        <ThreadSection
          selectedProject={activeProject}
          selectedProjectGitStatus={selectedProjectGitStatus}
          threads={state.threads}
          selectedThreadId={state.selectedThreadId}
          pendingApprovals={state.pendingApprovals}
          providers={state.providers}
          modelsByProvider={state.modelsByProvider}
          creatingThread={state.busy.creatingThread}
          onSelectThread={(threadId) => actions.selectThread(threadId)}
          onCreateThread={(req) => actions.createThread(req)}
          onDeleteThread={(threadId) => actions.deleteThread(threadId)}
          onLoadModels={(provider, refresh) => actions.loadModels(provider, refresh)}
        />
      </div>
    </div>
  );
}
