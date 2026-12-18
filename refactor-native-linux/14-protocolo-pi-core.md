# 14 — Contrato do protocolo: 136 canais IPC para operações e eventos JSON-RPC

Este documento define o contrato canônico da porta Linux: os 136 canais de `desktopIpc` em [`apps/desktop/contracts/ipc.ts`](../apps/desktop/contracts/ipc.ts) passam a ser operações e eventos JSON-RPC entre a UI React, a casca Tauri (WebKitGTK) e o núcleo `pi-core` em Node, ligados por um socket Unix. O contrato legível por máquina está em [`protocol-map.json`](protocol-map.json) e o teste de contrato em [`scripts/protocol-map.test.mjs`](../scripts/protocol-map.test.mjs).

Esta tarefa é **somente de contrato**: nenhum código de produção foi alterado, nada foi medido de novo aqui e os números de desempenho desta página são **metas propostas**, não resultados. O baseline medido do Electron continua em [`perf-budgets.md`](perf-budgets.md).

## 1. Classificação e donos

A classificação de cada um dos 136 canais foi extraída do comportamento real do Electron, não de chute:

- `apps/desktop/electron/preload.ts` diz se o renderer usa `ipcRenderer.invoke`, `ipcRenderer.send`, `ipcRenderer.sendSync` ou `ipcRenderer.on`/`subscribeIpc`.
- `apps/desktop/electron/ipc/register-desktop-ipc.ts` (e os módulos de review, extension views e workbench) diz se o processo principal registra `ipcMain.handle`, `mainFrameHandler` ou `ipcMain.on`.
- `apps/desktop/electron/windows/window-owner.ts`, `main.ts`, `pending-draft-flush.ts`, `extensions/`, `platform/` e `ipc/extension-view-requests.ts` dizem quais canais são pushes do processo principal (`webContents.send`).

Tipos usados no mapa:

- **request**: operação JSON-RPC com `id`, parâmetros e resposta (`result` ou `error`). Hoje corresponde a `invoke` (114 canais) mais `readClipboardImage`, que hoje é `sendSync` e vira request assíncrono.
- **event**: push JSON-RPC do servidor/encaixe para o cliente/UI (sem `id`; envelope de evento). Hoje corresponde a `ipcRenderer.on`/`subscribeIpc` no preload.
- **notification**: operação JSON-RPC fire-and-forget, sem `id` e sem resposta. Hoje corresponde aos 5 `ipcRenderer.send`.
- **local**: operação resolvida na própria casca/preload, sem IPC. Nenhum dos 136 canais de `desktopIpc` é local hoje; `getPathForFile` é um método local fora de `desktopIpc` e está tratado como caso especial na seção 3.

Donos:

- **pi-core**: estado do app e domínio — workspaces, sessões/threads, composer, transcript, árvore de sessões, workbench, tarefas agendadas, configurações, providers/modelos, MCP, skills, extensões e extension views/actions, review/git, arquivos do workspace, terminal PTY e `ping`/handshake.
- **casca Tauri** (`tauri-shell` no JSON): integração nativa — janela e foco, diálogos e seletores, clipboard, abrir/revelar no sistema, editores externos, permissões de notificação, tema nativo, ciclo de vida (flush de rascunho ao fechar, relaunch, abrir URL externa).
- Quando uma operação da casca também precisa de estado do domínio (por exemplo `pickWorkspace`, `pickComposerAttachments`, `setThemeMode` e o ack de rascunho), a casca é a dona do endpoint: executa o diálogo/efeito nativo e chama ou aguarda o `pi-core` antes de responder, para que a UI tenha um único ponto de entrada.
- Eventos de dono `pi-core` atravessam o socket (`pi-core` → casca → WebKit); eventos de dono `tauri-shell` nascem na casca e não custam round-trip no socket.

Contagens do contrato atual (verificadas pelo teste):

| Dimensão            | Valor                                                              |
| ------------------- | ------------------------------------------------------------------ |
| Total de canais     | 136                                                                |
| Dono `pi-core`      | 104 (93 request, 9 event, 2 notification)                          |
| Dono `casca Tauri`  | 32 (22 request, 7 event, 3 notification)                           |
| Tipo `request`      | 115 (114 `invoke` + 1 `sendSync`, `readClipboardImage`)            |
| Tipo `event`        | 16 (`on`/`subscribeIpc`)                                           |
| Tipo `notification` | 5 (`send`)                                                         |
| Tipo `local`        | 0 canais de `desktopIpc` (`getPathForFile` é método local à parte) |

## 2. Tabela completa dos 136 canais

Nomes JSON-RPC: cada método/evento usa exatamente a string do canal (`app:ping`, `pi-gui:...`). A direção e o envelope vêm do tipo e do dono; não existe um segundo dicionário de nomes para divergir do contrato. A tabela está na ordem de `desktopIpc` e o teste de contrato falha se faltar, duplicar ou sobrar qualquer canal no mapa ou nesta tabela.

| Chave                                 | Canal                                           | Tipo         | JSON-RPC                                        | Dono        | Comportamento no Electron             |
| ------------------------------------- | ----------------------------------------------- | ------------ | ----------------------------------------------- | ----------- | ------------------------------------- |
| `extensionViewOpenFile`               | `pi-gui:extension-view-open-file`               | event        | `pi-gui:extension-view-open-file`               | pi-core     | on ← webContents.send (push)          |
| `listExtensionViews`                  | `pi-gui:list-extension-views`                   | request      | `pi-gui:list-extension-views`                   | pi-core     | invoke → handle                       |
| `openExtensionView`                   | `pi-gui:open-extension-view`                    | request      | `pi-gui:open-extension-view`                    | pi-core     | invoke → handle                       |
| `sendExtensionViewMessage`            | `pi-gui:send-extension-view-message`            | request      | `pi-gui:send-extension-view-message`            | pi-core     | invoke → handle                       |
| `closeExtensionView`                  | `pi-gui:close-extension-view`                   | request      | `pi-gui:close-extension-view`                   | pi-core     | invoke → handle                       |
| `runExtensionAction`                  | `pi-gui:run-extension-action`                   | request      | `pi-gui:run-extension-action`                   | pi-core     | invoke → handle                       |
| `extensionViewMessage`                | `pi-gui:extension-view-message`                 | event        | `pi-gui:extension-view-message`                 | pi-core     | on ← webContents.send (push)          |
| `extensionViewCatalogChanged`         | `pi-gui:extension-view-catalog-changed`         | event        | `pi-gui:extension-view-catalog-changed`         | pi-core     | on ← webContents.send (push)          |
| `stateRequest`                        | `pi-gui:state-request`                          | request      | `pi-gui:state-request`                          | pi-core     | invoke → handle                       |
| `stateChanged`                        | `pi-gui:state-changed`                          | event        | `pi-gui:state-changed`                          | pi-core     | on ← webContents.send (push)          |
| `getTaskWorkbenchTemplate`            | `pi-gui:get-task-workbench-template`            | request      | `pi-gui:get-task-workbench-template`            | pi-core     | invoke → handle                       |
| `saveTaskWorkbenchTemplate`           | `pi-gui:save-task-workbench-template`           | request      | `pi-gui:save-task-workbench-template`           | pi-core     | invoke → handle                       |
| `selectedTranscriptRequest`           | `pi-gui:selected-transcript-request`            | request      | `pi-gui:selected-transcript-request`            | pi-core     | invoke → handle                       |
| `selectedTranscriptChanged`           | `pi-gui:selected-transcript-changed`            | event        | `pi-gui:selected-transcript-changed`            | pi-core     | on ← webContents.send (push)          |
| `selectedTranscriptResend`            | `pi-gui:selected-transcript-resend`             | notification | `pi-gui:selected-transcript-resend`             | pi-core     | send → ipcMain.on (sem resposta)      |
| `extensionUiChanged`                  | `pi-gui:extension-ui-changed`                   | event        | `pi-gui:extension-ui-changed`                   | pi-core     | on ← webContents.send (push)          |
| `appCommand`                          | `pi-gui:app-command`                            | event        | `pi-gui:app-command`                            | casca Tauri | on ← webContents.send (push)          |
| `workspacePicked`                     | `pi-gui:workspace-picked`                       | event        | `pi-gui:workspace-picked`                       | casca Tauri | on ← webContents.send (push)          |
| `clipboardImagePasted`                | `pi-gui:clipboard-image-pasted`                 | event        | `pi-gui:clipboard-image-pasted`                 | casca Tauri | on ← webContents.send (push)          |
| `addWorkspacePath`                    | `pi-gui:add-workspace-path`                     | request      | `pi-gui:add-workspace-path`                     | pi-core     | invoke → handle                       |
| `pickWorkspace`                       | `pi-gui:pick-workspace`                         | request      | `pi-gui:pick-workspace`                         | casca Tauri | invoke → handle                       |
| `selectWorkspace`                     | `pi-gui:select-workspace`                       | request      | `pi-gui:select-workspace`                       | pi-core     | invoke → handle                       |
| `renameWorkspace`                     | `pi-gui:rename-workspace`                       | request      | `pi-gui:rename-workspace`                       | pi-core     | invoke → handle                       |
| `removeWorkspace`                     | `pi-gui:remove-workspace`                       | request      | `pi-gui:remove-workspace`                       | pi-core     | invoke → handle                       |
| `reorderWorkspaces`                   | `pi-gui:reorder-workspaces`                     | request      | `pi-gui:reorder-workspaces`                     | pi-core     | invoke → handle                       |
| `reorderPinnedSessions`               | `pi-gui:reorder-pinned-sessions`                | request      | `pi-gui:reorder-pinned-sessions`                | pi-core     | invoke → handle                       |
| `openWorkspaceInFinder`               | `pi-gui:open-workspace-in-finder`               | request      | `pi-gui:open-workspace-in-finder`               | casca Tauri | invoke → handle                       |
| `listEditors`                         | `pi-gui:list-editors`                           | request      | `pi-gui:list-editors`                           | casca Tauri | invoke → handle                       |
| `setPreferredEditor`                  | `pi-gui:set-preferred-editor`                   | request      | `pi-gui:set-preferred-editor`                   | casca Tauri | invoke → handle                       |
| `openWorkspaceInEditor`               | `pi-gui:open-workspace-in-editor`               | request      | `pi-gui:open-workspace-in-editor`               | casca Tauri | invoke → handle                       |
| `createWorktree`                      | `pi-gui:create-worktree`                        | request      | `pi-gui:create-worktree`                        | pi-core     | invoke → handle                       |
| `removeWorktree`                      | `pi-gui:remove-worktree`                        | request      | `pi-gui:remove-worktree`                        | pi-core     | invoke → handle                       |
| `openSkillInFinder`                   | `pi-gui:open-skill-in-finder`                   | request      | `pi-gui:open-skill-in-finder`                   | casca Tauri | invoke → handle                       |
| `openExtensionInFinder`               | `pi-gui:open-extension-in-finder`               | request      | `pi-gui:open-extension-in-finder`               | casca Tauri | invoke → handle                       |
| `syncCurrentWorkspace`                | `pi-gui:sync-current-workspace`                 | request      | `pi-gui:sync-current-workspace`                 | pi-core     | invoke → handle                       |
| `selectSession`                       | `pi-gui:select-session`                         | request      | `pi-gui:select-session`                         | pi-core     | invoke → handle                       |
| `renameSession`                       | `pi-gui:rename-session`                         | request      | `pi-gui:rename-session`                         | pi-core     | invoke → handle                       |
| `archiveSession`                      | `pi-gui:archive-session`                        | request      | `pi-gui:archive-session`                        | pi-core     | invoke → handle                       |
| `unarchiveSession`                    | `pi-gui:unarchive-session`                      | request      | `pi-gui:unarchive-session`                      | pi-core     | invoke → handle                       |
| `markSessionRead`                     | `pi-gui:mark-session-read`                      | request      | `pi-gui:mark-session-read`                      | pi-core     | invoke → handle                       |
| `setSessionPinned`                    | `pi-gui:set-session-pinned`                     | request      | `pi-gui:set-session-pinned`                     | pi-core     | invoke → handle                       |
| `createSession`                       | `pi-gui:create-session`                         | request      | `pi-gui:create-session`                         | pi-core     | invoke → handle                       |
| `startThread`                         | `pi-gui:start-thread`                           | request      | `pi-gui:start-thread`                           | pi-core     | invoke → handle                       |
| `forkThread`                          | `pi-gui:fork-thread`                            | request      | `pi-gui:fork-thread`                            | pi-core     | invoke → handle                       |
| `sendChildThreadFollowUp`             | `pi-gui:send-child-thread-follow-up`            | request      | `pi-gui:send-child-thread-follow-up`            | pi-core     | invoke → handle                       |
| `setChildSupervisionLoop`             | `pi-gui:set-child-supervision-loop`             | request      | `pi-gui:set-child-supervision-loop`             | pi-core     | invoke → handle                       |
| `createScheduledTask`                 | `pi-gui:create-scheduled-task`                  | request      | `pi-gui:create-scheduled-task`                  | pi-core     | invoke → handle                       |
| `updateScheduledTask`                 | `pi-gui:update-scheduled-task`                  | request      | `pi-gui:update-scheduled-task`                  | pi-core     | invoke → handle                       |
| `deleteScheduledTask`                 | `pi-gui:delete-scheduled-task`                  | request      | `pi-gui:delete-scheduled-task`                  | pi-core     | invoke → handle                       |
| `beginScheduledTaskInterview`         | `pi-gui:begin-scheduled-task-interview`         | request      | `pi-gui:begin-scheduled-task-interview`         | pi-core     | invoke → handle                       |
| `cancelCurrentRun`                    | `pi-gui:cancel-current-run`                     | request      | `pi-gui:cancel-current-run`                     | pi-core     | invoke → handle                       |
| `setActiveView`                       | `pi-gui:set-active-view`                        | request      | `pi-gui:set-active-view`                        | pi-core     | invoke → handle                       |
| `setSidebarCollapsed`                 | `pi-gui:set-sidebar-collapsed`                  | request      | `pi-gui:set-sidebar-collapsed`                  | pi-core     | invoke → handle                       |
| `setThreadGrouping`                   | `pi-gui:set-thread-grouping`                    | request      | `pi-gui:set-thread-grouping`                    | pi-core     | invoke → handle                       |
| `setWorkspaceCollapsed`               | `pi-gui:set-workspace-collapsed`                | request      | `pi-gui:set-workspace-collapsed`                | pi-core     | invoke → handle                       |
| `refreshRuntime`                      | `pi-gui:refresh-runtime`                        | request      | `pi-gui:refresh-runtime`                        | pi-core     | invoke → handle                       |
| `setModelSettingsScopeMode`           | `pi-gui:set-model-settings-scope-mode`          | request      | `pi-gui:set-model-settings-scope-mode`          | pi-core     | invoke → handle                       |
| `setDefaultModel`                     | `pi-gui:set-default-model`                      | request      | `pi-gui:set-default-model`                      | pi-core     | invoke → handle                       |
| `setDefaultThinkingLevel`             | `pi-gui:set-default-thinking-level`             | request      | `pi-gui:set-default-thinking-level`             | pi-core     | invoke → handle                       |
| `setSessionModel`                     | `pi-gui:set-session-model`                      | request      | `pi-gui:set-session-model`                      | pi-core     | invoke → handle                       |
| `setSessionThinkingLevel`             | `pi-gui:set-session-thinking-level`             | request      | `pi-gui:set-session-thinking-level`             | pi-core     | invoke → handle                       |
| `loginProvider`                       | `pi-gui:login-provider`                         | request      | `pi-gui:login-provider`                         | pi-core     | invoke → handle                       |
| `logoutProvider`                      | `pi-gui:logout-provider`                        | request      | `pi-gui:logout-provider`                        | pi-core     | invoke → handle                       |
| `setProviderApiKey`                   | `pi-gui:set-provider-api-key`                   | request      | `pi-gui:set-provider-api-key`                   | pi-core     | invoke → handle                       |
| `listCustomProviders`                 | `pi-gui:list-custom-providers`                  | request      | `pi-gui:list-custom-providers`                  | pi-core     | invoke → handle                       |
| `setCustomProvider`                   | `pi-gui:set-custom-provider`                    | request      | `pi-gui:set-custom-provider`                    | pi-core     | invoke → handle                       |
| `deleteCustomProvider`                | `pi-gui:delete-custom-provider`                 | request      | `pi-gui:delete-custom-provider`                 | pi-core     | invoke → handle                       |
| `probeCustomProviderModels`           | `pi-gui:probe-custom-provider-models`           | request      | `pi-gui:probe-custom-provider-models`           | pi-core     | invoke → handle                       |
| `setEnableSkillCommands`              | `pi-gui:set-enable-skill-commands`              | request      | `pi-gui:set-enable-skill-commands`              | pi-core     | invoke → handle                       |
| `setScopedModelPatterns`              | `pi-gui:set-scoped-model-patterns`              | request      | `pi-gui:set-scoped-model-patterns`              | pi-core     | invoke → handle                       |
| `setSkillEnabled`                     | `pi-gui:set-skill-enabled`                      | request      | `pi-gui:set-skill-enabled`                      | pi-core     | invoke → handle                       |
| `setExtensionEnabled`                 | `pi-gui:set-extension-enabled`                  | request      | `pi-gui:set-extension-enabled`                  | pi-core     | invoke → handle                       |
| `listMcpServers`                      | `pi-gui:list-mcp-servers`                       | request      | `pi-gui:list-mcp-servers`                       | pi-core     | invoke → handle                       |
| `addMcpServer`                        | `pi-gui:add-mcp-server`                         | request      | `pi-gui:add-mcp-server`                         | pi-core     | invoke → handle                       |
| `removeMcpServer`                     | `pi-gui:remove-mcp-server`                      | request      | `pi-gui:remove-mcp-server`                      | pi-core     | invoke → handle                       |
| `setMcpServerEnabled`                 | `pi-gui:set-mcp-server-enabled`                 | request      | `pi-gui:set-mcp-server-enabled`                 | pi-core     | invoke → handle                       |
| `setCodemodeAlwaysOn`                 | `pi-gui:set-codemode-always-on`                 | request      | `pi-gui:set-codemode-always-on`                 | pi-core     | invoke → handle                       |
| `respondToHostUiRequest`              | `pi-gui:respond-to-host-ui-request`             | request      | `pi-gui:respond-to-host-ui-request`             | pi-core     | invoke → handle                       |
| `setNotificationPreferences`          | `pi-gui:set-notification-preferences`           | request      | `pi-gui:set-notification-preferences`           | pi-core     | invoke → handle                       |
| `setIntegratedTerminalShell`          | `pi-gui:set-integrated-terminal-shell`          | request      | `pi-gui:set-integrated-terminal-shell`          | pi-core     | invoke → handle                       |
| `setEnableTransparency`               | `pi-gui:set-enable-transparency`                | request      | `pi-gui:set-enable-transparency`                | casca Tauri | invoke → handle                       |
| `terminalEnsurePanel`                 | `pi-gui:terminal-ensure-panel`                  | request      | `pi-gui:terminal-ensure-panel`                  | pi-core     | invoke → handle                       |
| `terminalCreateSession`               | `pi-gui:terminal-create-session`                | request      | `pi-gui:terminal-create-session`                | pi-core     | invoke → handle                       |
| `terminalSetActiveSession`            | `pi-gui:terminal-set-active-session`            | request      | `pi-gui:terminal-set-active-session`            | pi-core     | invoke → handle                       |
| `terminalWrite`                       | `pi-gui:terminal-write`                         | request      | `pi-gui:terminal-write`                         | pi-core     | invoke → handle                       |
| `terminalResize`                      | `pi-gui:terminal-resize`                        | request      | `pi-gui:terminal-resize`                        | pi-core     | invoke → handle                       |
| `terminalRestartSession`              | `pi-gui:terminal-restart-session`               | request      | `pi-gui:terminal-restart-session`               | pi-core     | invoke → handle                       |
| `terminalCloseSession`                | `pi-gui:terminal-close-session`                 | request      | `pi-gui:terminal-close-session`                 | pi-core     | invoke → handle                       |
| `terminalSetTitle`                    | `pi-gui:terminal-set-title`                     | request      | `pi-gui:terminal-set-title`                     | pi-core     | invoke → handle                       |
| `terminalSetFocused`                  | `pi-gui:terminal-set-focused`                   | notification | `pi-gui:terminal-set-focused`                   | pi-core     | send → ipcMain.on (sem resposta)      |
| `sidePanelSetFocused`                 | `pi-gui:side-panel-set-focused`                 | notification | `pi-gui:side-panel-set-focused`                 | casca Tauri | send → ipcMain.on (sem resposta)      |
| `terminalData`                        | `pi-gui:terminal-data`                          | event        | `pi-gui:terminal-data`                          | pi-core     | on ← webContents.send (push)          |
| `terminalExit`                        | `pi-gui:terminal-exit`                          | event        | `pi-gui:terminal-exit`                          | pi-core     | on ← webContents.send (push)          |
| `terminalError`                       | `pi-gui:terminal-error`                         | event        | `pi-gui:terminal-error`                         | pi-core     | on ← webContents.send (push)          |
| `getNotificationPermissionStatus`     | `pi-gui:get-notification-permission-status`     | request      | `pi-gui:get-notification-permission-status`     | casca Tauri | invoke → handle                       |
| `requestNotificationPermission`       | `pi-gui:request-notification-permission`        | request      | `pi-gui:request-notification-permission`        | casca Tauri | invoke → handle                       |
| `openSystemNotificationSettings`      | `pi-gui:open-system-notification-settings`      | request      | `pi-gui:open-system-notification-settings`      | casca Tauri | invoke → handle                       |
| `notificationPermissionStatusChanged` | `pi-gui:notification-permission-status-changed` | event        | `pi-gui:notification-permission-status-changed` | casca Tauri | on ← webContents.send (push)          |
| `pickComposerAttachments`             | `pi-gui:pick-composer-attachments`              | request      | `pi-gui:pick-composer-attachments`              | casca Tauri | invoke → handle                       |
| `readClipboardImage`                  | `pi-gui:read-clipboard-image`                   | request      | `pi-gui:read-clipboard-image`                   | casca Tauri | sendSync → ipcMain.on (síncrono hoje) |
| `addComposerAttachments`              | `pi-gui:add-composer-attachments`               | request      | `pi-gui:add-composer-attachments`               | pi-core     | invoke → handle                       |
| `removeComposerAttachment`            | `pi-gui:remove-composer-attachment`             | request      | `pi-gui:remove-composer-attachment`             | pi-core     | invoke → handle                       |
| `editQueuedComposerMessage`           | `pi-gui:edit-queued-composer-message`           | request      | `pi-gui:edit-queued-composer-message`           | pi-core     | invoke → handle                       |
| `cancelQueuedComposerEdit`            | `pi-gui:cancel-queued-composer-edit`            | request      | `pi-gui:cancel-queued-composer-edit`            | pi-core     | invoke → handle                       |
| `removeQueuedComposerMessage`         | `pi-gui:remove-queued-composer-message`         | request      | `pi-gui:remove-queued-composer-message`         | pi-core     | invoke → handle                       |
| `steerQueuedComposerMessage`          | `pi-gui:steer-queued-composer-message`          | request      | `pi-gui:steer-queued-composer-message`          | pi-core     | invoke → handle                       |
| `persistComposerDraft`                | `pi-gui:persist-composer-draft`                 | request      | `pi-gui:persist-composer-draft`                 | pi-core     | invoke → handle                       |
| `updateComposerDraft`                 | `pi-gui:update-composer-draft`                  | request      | `pi-gui:update-composer-draft`                  | pi-core     | invoke → handle                       |
| `flushPendingComposerDraft`           | `pi-gui:flush-pending-composer-draft`           | event        | `pi-gui:flush-pending-composer-draft`           | casca Tauri | on ← webContents.send (push)          |
| `pendingComposerDraftFlushed`         | `pi-gui:pending-composer-draft-flushed`         | request      | `pi-gui:pending-composer-draft-flushed`         | casca Tauri | invoke → handle                       |
| `submitComposer`                      | `pi-gui:submit-composer`                        | request      | `pi-gui:submit-composer`                        | pi-core     | invoke → handle                       |
| `getSessionTree`                      | `pi-gui:get-session-tree`                       | request      | `pi-gui:get-session-tree`                       | pi-core     | invoke → handle                       |
| `navigateSessionTree`                 | `pi-gui:navigate-session-tree`                  | request      | `pi-gui:navigate-session-tree`                  | pi-core     | invoke → handle                       |
| `toggleWindowMaximize`                | `pi-gui:toggle-window-maximize`                 | request      | `pi-gui:toggle-window-maximize`                 | casca Tauri | invoke → handle                       |
| `minimizeWindow`                      | `pi-gui:minimize-window`                        | notification | `pi-gui:minimize-window`                        | casca Tauri | send → ipcMain.on (sem resposta)      |
| `closeWindow`                         | `pi-gui:close-window`                           | notification | `pi-gui:close-window`                           | casca Tauri | send → ipcMain.on (sem resposta)      |
| `listWorkspaceFiles`                  | `pi-gui:list-workspace-files`                   | request      | `pi-gui:list-workspace-files`                   | pi-core     | invoke → handle                       |
| `readWorkspaceFile`                   | `pi-gui:read-workspace-file`                    | request      | `pi-gui:read-workspace-file`                    | pi-core     | invoke → handle                       |
| `revealWorkspaceFile`                 | `pi-gui:reveal-workspace-file`                  | request      | `pi-gui:reveal-workspace-file`                  | casca Tauri | invoke → handle                       |
| `getChangedFiles`                     | `pi-gui:get-changed-files`                      | request      | `pi-gui:get-changed-files`                      | pi-core     | invoke → handle                       |
| `getFileDiff`                         | `pi-gui:get-file-diff`                          | request      | `pi-gui:get-file-diff`                          | pi-core     | invoke → handle                       |
| `stageFile`                           | `pi-gui:stage-file`                             | request      | `pi-gui:stage-file`                             | pi-core     | invoke → handle                       |
| `getTurnChanges`                      | `pi-gui:get-turn-changes`                       | request      | `pi-gui:get-turn-changes`                       | pi-core     | invoke → handle                       |
| `getReview`                           | `pi-gui:get-review`                             | request      | `pi-gui:get-review`                             | pi-core     | invoke → handle                       |
| `getReviewFile`                       | `pi-gui:get-review-file`                        | request      | `pi-gui:get-review-file`                        | pi-core     | invoke → handle                       |
| `setReviewFileReviewed`               | `pi-gui:set-review-file-reviewed`               | request      | `pi-gui:set-review-file-reviewed`               | pi-core     | invoke → handle                       |
| `changeReviewFileStage`               | `pi-gui:change-review-file-stage`               | request      | `pi-gui:change-review-file-stage`               | pi-core     | invoke → handle                       |
| `getThemeMode`                        | `pi-gui:get-theme-mode`                         | request      | `pi-gui:get-theme-mode`                         | casca Tauri | invoke → handle                       |
| `getResolvedTheme`                    | `pi-gui:get-resolved-theme`                     | request      | `pi-gui:get-resolved-theme`                     | casca Tauri | invoke → handle                       |
| `setThemeMode`                        | `pi-gui:set-theme-mode`                         | request      | `pi-gui:set-theme-mode`                         | casca Tauri | invoke → handle                       |
| `setThemePresetId`                    | `pi-gui:set-theme-preset-id`                    | request      | `pi-gui:set-theme-preset-id`                    | casca Tauri | invoke → handle                       |
| `themeChanged`                        | `pi-gui:theme-changed`                          | event        | `pi-gui:theme-changed`                          | casca Tauri | on ← webContents.send (push)          |
| `windowFocused`                       | `pi-gui:window-focused`                         | event        | `pi-gui:window-focused`                         | casca Tauri | on ← webContents.send (push)          |
| `ping`                                | `app:ping`                                      | request      | `app:ping`                                      | pi-core     | invoke → handle                       |
| `openExternal`                        | `app:open-external`                             | request      | `app:open-external`                             | casca Tauri | invoke → handle                       |
| `relaunchApplication`                 | `pi-gui:relaunch-application`                   | request      | `pi-gui:relaunch-application`                   | casca Tauri | invoke → handle                       |

Validação: **136/136** canais entre `desktopIpc`, `protocol-map.json` e esta tabela (sem faltas, duplicatas ou sobras).

## 3. Casos especiais

### `readClipboardImage` — de `sendSync` para request assíncrono

Hoje `preload.ts` chama `ipcRenderer.sendSync(desktopIpc.readClipboardImage)` e o principal responde com `ipcMain.on` atribuindo `event.returnValue = capabilities.readClipboardImage()` (`register-desktop-ipc.ts`). No contrato novo o canal `pi-gui:read-clipboard-image` é um **request JSON-RPC** (`request/response`, dono casca Tauri), servido localmente pela casca (clipboard é API nativa; não precisa de round-trip até o `pi-core`). A API exposta deixa de devolver `ClipboardImageRead` de forma síncrona e passa a devolver `Promise<ClipboardImageRead>`, com erro JSON-RPC quando a leitura falha. Consequências:

- A thread da UI/WebKit nunca fica bloqueada esperando o principal; o custo é uma microtarefa assíncrona local, não um bloqueio síncrono.
- Os chamadores do composer (atalho de colar/colagem) passam a `await readClipboardImage()` dentro de um handler assíncrono; o fluxo de colagem existente (`clipboardImagePasted`, evento da casca) continua empurrando a imagem lida sem solicitação.
- Se a leitura for necessária durante um evento de colagem, a casca pode resolver a imagem antes de emitir `clipboardImagePasted`, preservando o comportamento observável.
- Não há `returnValue` compartilhado nem risco de deadlock entre processos; o request tem timeout e erro padronizados.

### Canais `send` fire-and-forget (notifications)

São exatamente **5** canais, todos `notification` (JSON-RPC sem `id`, sem resposta e sem erro de retorno): `selectedTranscriptResend` e `terminalSetFocused` (pi-core), `sidePanelSetFocused`, `minimizeWindow` e `closeWindow` (casca Tauri). A UI já os ignora no retorno (`minimizeWindow`/`closeWindow`/`resendSelectedTranscript` não devolvem promessa útil; os dois de foco fazem `Promise.resolve()` depois do `send`). No protocolo, o cliente não abre entrada de resposta para eles; erros de envio só aparecem como fechamento/erro de conexão. O `pi-core` ainda pode responder a `selectedTranscriptResend` emitindo o evento `selectedTranscriptChanged` completo, como hoje `window-owner.ts` faz ao limpar o último transcript publicado.

### Handshake `flushPendingComposerDraft` / `pendingComposerDraftFlushed`

O fechamento de janela ou troca de thread por extensão pede que o renderer salve o rascunho debounced antes de sumir (`pending-draft-flush.ts`). O fluxo é um handshake de dois passos e os dois canais têm papéis diferentes:

1. A casca inicia o flush e envia o evento `flushPendingComposerDraft` com `requestId` (push casca → UI/preload; dono casca Tauri).
2. O preload/UI executa todos os handlers registrados, espera `Promise.allSettled`, e então chama o **request** `pendingComposerDraftFlushed(requestId)` (UI → casca; dono casca Tauri) para confirmar.
3. A casca só considera o flush concluído ao receber o ack do mesmo `requestId`; se a janela morrer ou o tempo limite estourar, ela segue o fechamento sem esperar para sempre. O ack deve ser aceito apenas da main frame da janela dona.

Os saves em si (`persistComposerDraft`/`updateComposerDraft`) continuam sendo requests para o `pi-core`. Se o socket estiver lento, o ack não deve ser descartado; ele é parte do ciclo de vida da janela e tem orçamento próprio.

### `getPathForFile` — resolvido no preload/casca, sem IPC

`getPathForFile` é um método de `PiDesktopApi`, mas **não** é uma chave de `desktopIpc` e por isso não entra no mapa de 136 canais. No Electron ele usa `webUtils.getPathForFile(file)` no preload. Na casca Tauri, o caminho do arquivo chega pelo evento nativo de arrastar-e-soltar/seletor da casca e é resolvido localmente, sem JSON-RPC e sem expor `File` pelo contrato; a UI recebe o caminho como string. Arquivos nunca são serializados em JSON-RPC.

### Extension views: documento e assets do iframe

As extension views vivem em iframes opacos servidos pelo esquema `pi-extension://<connectionId>/`. Além dos canais de controle dos 136 canais de `desktopIpc`, o `pi-core` expõe dois métodos JSON-RPC internos de leitura, usados pela casca para montar o documento e entregar os assets do build da extensão sem expor o sistema de arquivos:

- `pi-gui:get-extension-view-document` (`request`, dono `pi-core`): recebe `{ "connectionId": "..." }` e devolve `{ connectionId, frameUrl, mimeType, content, contentSecurityPolicy }`. O `content` é o documento HTML inicial do iframe com o nonce do script inline e o `<meta http-equiv="Content-Security-Policy">`; `contentSecurityPolicy` repete a política efetiva (`sandbox allow-scripts`, `connect-src 'none'`, sem `allow-same-origin`) para a casca aplicar também como cabeçalho. Só a conexão viva e pertencente ao mesmo cliente que a abriu pode ler o documento.
- `pi-gui:get-extension-view-asset` (`request`, dono `pi-core`): recebe `{ "connectionId": "...", "path": "desktop.js" }` (ou `_host/frame-bridge.js` para assets do host previamente permitidos) e devolve `{ connectionId, path, mimeType, bytes, content? }`, com `bytes` em base64 e `content` em UTF-8 quando o tipo é textual. O caminho é decodificado e confinado ao `dist` validado da extensão: travessia (`..`, `%2e%2e`, `%5c`), caminhos absolutos, NUL e symlinks para fora do build são rejeitados; o dono da conexão também é revalidado antes da leitura.

Esses dois métodos são transporte interno do iframe (não fazem parte dos 136 canais de `desktopIpc` nem da tabela de `protocol-map.json`); a UI continua usando `openExtensionView`, `sendExtensionViewMessage` e `closeExtensionView`.

### Pushes: `stateChanged`, `selectedTranscriptChanged`, `appCommand`, `terminalData`, `terminalExit`, `terminalError`

- `stateChanged` (event, pi-core): estado projetado por janela. Substitui snapshots intermediários; `runtimeByWorkspace` é omitido quando não mudou desde o último push àquela conexão/janela (seção 5). A primeira publicação, reload ou reconexão envia o estado completo.
- `selectedTranscriptChanged` (event, pi-core): payload `SelectedTranscriptRecord | SelectedTranscriptPatch | null`. Em writes incrementais envia patch; no primeiro envio, no resend ou quando não há patch seguro, envia o registro completo (seção 5).
- `appCommand` (event, casca Tauri): atalhos de teclado da janela (inclusive comandos enfileirados antes de o React assinar, via `createDesktopCommandSubscription`). Não cruza o socket.
- `terminalData` (event, pi-core): fluxo do PTY; alto volume e ordenado por terminal. Pode ser coalescido em lotes maiores, nunca reordenado.
- `terminalExit` e `terminalError` (event, pi-core): eventos terminais de ciclo de vida do terminal. **Nunca** são descartados, coalescidos para longe nem descartados por backpressure; devem ser entregues mesmo se `terminalData` estiver atrasado.

## 4. Versionamento do protocolo

O campo de versão é `protocolVersion` (inteiro, major; começa em `1`) e aparece no handshake inicial entre a casca e o `pi-core`, junto com `coreVersion` (string informativa), `maxMessageBytes` e `capabilities`.

Handshake proposto (método interno reservado, fora dos 136 canais de UI):

```json
// casca -> pi-core (request)
{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "pi-gui:handshake",
  "params": {
    "protocolVersion": 1,
    "minVersion": 1,
    "client": "tauri-shell",
    "appVersion": "1.0.1",
    "capabilities": ["terminal", "theme", "clipboard"]
  }
}

// pi-core -> casca (response)
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "protocolVersion": 1,
    "coreVersion": "0.0.0",
    "maxMessageBytes": 8388608,
    "capabilities": ["workspace-files", "review", "terminal"]
  }
}
```

Regras de compatibilidade:

- A versão é negociada uma única vez no handshake; não se repete `protocolVersion` em cada mensagem (economia de bytes). Depois do handshake, o socket está fixado nessa major.
- Mudanças **compatíveis** (novo método, novo evento, novos campos opcionais, novo valor de capability) incrementam a minor interna e são anunciadas em `capabilities`/documentação; campos desconhecidos em parâmetros são rejeitados quando o decode for estrito, e eventos desconhecidos são ignorados pelo cliente.
- Mudanças **quebráveis** (remover/renomear canal, mudar tipo de parâmetro/resultado, mudar semântica de payload) incrementam a major (`protocolVersion` + 1). A casca aceita apenas a mesma major; se não houver interseção entre `protocolVersion`/`minVersion` das duas pontas, o `pi-core` responde erro JSON-RPC de versão não suportada (código reservado, por exemplo `-32001`), o socket é fechado e a UI mostra erro de incompatibilidade sem tentar adivinhar o contrato.
- Dentro da mesma major, a casca pode ser mais nova que o `pi-core` (ou vice-versa): operações de canais antigos continuam válidas e métodos desconhecidos devolvem `-32601`; parâmetros inválidos devolvem `-32602`. O mapa de 136 canais tem uma versão de contrato própria ligada a `protocolVersion`.

## 5. Regras de desempenho (propostas)

Nada nesta seção foi medido nesta tarefa: são decisões de contrato e metas propostas para calibrar contra [`perf-budgets.md`](perf-budgets.md) quando a porta existir. O baseline medido do Electron está lá (por exemplo: PSS ocioso 359206 KiB, CPU ociosa 0,0667% de um núcleo, arranque 1290 ms, streaming seed 554 ms/burst 7 ms, terminal 2816 ms/625854 KiB/186% de CPU, 3 threads paralelas 4605 ms/436351 KiB/26,6% de CPU).

### Framing: NDJSON (uma escolha só)

Escolha: **NDJSON** — cada mensagem JSON-RPC é um objeto JSON UTF-8 compacto em uma única linha, terminada por `\n` (LF). `JSON.stringify` escapa quebras de linha dentro de strings, então o delimitador é inequívoco; não há BOM, indentação nem campos extras de envelope.

Justificativa frente a length-prefixed:

- É trivial de implementar e depurar nas duas pontas (Node e Rust), compatível com transporte por socket/stream e com ferramentas de log (`linha = frame`).
- O custo de varredura de `\n` é desprezível frente ao custo dominante, que é `JSON.parse`/serialização dos payloads; não adiciona um formato binário nem header de 4 bytes em cada frame pequeno (importante no streaming de muitos eventos).
- O limite de tamanho é aplicado por bytes UTF-8 ao acumular a linha, com corte explícito descrito abaixo.

Tamanho máximo de mensagem (**proposto**): **8 MiB** (`8_388_608` bytes UTF-8) por frame, alinhado ao `maxMessageBytes` do handshake. O emissor mede o byte length antes de escrever; se exceder, falha a operação localmente com erro `MESSAGE_TOO_LARGE` (não envia frame parcial). O receptor acumula no máximo o limite por frame; ao exceder sem encontrar `\n`, descarta o buffer, marca a conexão como envenenada, fecha o socket e rejeita requests pendentes, sem alocar memória ilimitada. Operações naturalmente grandes (preview de arquivo já truncado, transcrição) devem respeitar o limite ou usar chunking explícito; o cabeçalho de erro indica o limite.

### Streaming agrupado em 50 ms

O `pi-core` mantém a semântica do `StreamingUiPublisher` atual (`apps/desktop/electron/conversation/streaming-ui-publisher.ts`): `STREAMING_UI_PUBLISH_INTERVAL_MS = 50`, publicação trailing-edge **uma vez por intervalo para todas as sessões sujas**, não um timer por sessão. `assistantDelta`, `toolUpdated` e `sessionUpdated` de uma execução já conhecida são adiados e agrupados; eventos discretos (ex.: início de execução, conclusão, cancelamento, erro, mudança de seleção) fazem flush imediato apenas da sessão afetada, mantendo o `runningRunId` observado para que Stop→Send não seja adiado. Um burst de tokens não deve gerar um push de estado por token nem multiplicar o custo quando há agentes em paralelo.

### `runtimeByWorkspace` omitido quando não muda

`stateChanged` usa o tipo `PiDesktopStatePush`, em que `runtimeByWorkspace` é opcional. Cada conexão/janela lembra o último catálogo publicado (`lastPublishedCatalog`), como em `window-owner.ts`: se o catálogo projetado é o mesmo desde o último push, o campo é omitido do payload e a janela mantém o catálogo que já tem; quando muda, o campo vai completo e o cache é atualizado. Em primeira publicação, reload, reconexão ou troca de janela, o cache é invalidado e o estado completo é enviado. Isso evita reenviar o catálogo de modelos em cada tick de streaming.

### Patches de transcript em vez de registro completo

`selectedTranscriptChanged` envia `SelectedTranscriptRecord | SelectedTranscriptPatch | null`. O `pi-core` mantém o último transcript publicado por conexão e compara identidade de `transcript`/`schemaInfo` antes de serializar; se nada mudou, não emite. Quando há mudança incremental, envia `SelectedTranscriptPatch` (com `deleteCount` e `rows`) calculado a partir do publicado anterior; patch vazio (`deleteCount === 0` e `rows.length === 0`) é suprimido. O registro completo só vai no primeiro envio, após `selectedTranscriptResend`, quando não há base segura para patch ou ao recuperar um cliente que perdeu patches. A UI continua aplicando patch sobre o último registro conhecido e pode pedir resend se detectar lacuna.

### Backpressure no socket

O socket é tratado como assíncrono com fila limitada por conexão. Quando `write()` retorna `false` ou o buffer passa de um high-water mark (por exemplo **1 MiB proposto** por conexão), a casca e o `pi-core` aplicam esta política:

- **Streaming coalescível**: snapshots intermediários de `stateChanged` e patches de `selectedTranscriptChanged` são coalescidos — mantém-se apenas o estado mais recente por janela/conexão e acumula-se o patch pendente ou marca-se “transcript sujo” para enviar um patch consolidado/registro completo quando drenar. Snapshots antigos podem ser descartados porque o mais novo os substitui; nunca se acumula uma fila de N estados completos.
- **`terminalData`**: chunks consecutivos do mesmo terminal podem ser concatenados em lotes maiores, preservando ordem e bytes; se ainda houver pressão sustentada, o `pi-core` pausa a leitura do PTY (fluxo a montante) até o dreno, em vez de descartar saída silenciosamente.
- **Nunca descartar**: respostas de request, erros, eventos terminais (`terminalExit`, `terminalError`), eventos de ciclo de vida (incluindo `flushPendingComposerDraft`/ack e `appCommand`) e mudanças discretas de estado/transcript. Eles entram em fila dedicada não descartável; se o produtor for mais rápido que o consumidor, o produtor é pausado/limitado (ex.: agente/PTY) até drenar.
- **Ordem e isolamento**: cada conexão tem sua própria fila FIFO de eventos; um cliente lento não bloqueia a publicação para outra janela. Ao detectar cliente morto/backpressure insustentável, fecha-se a conexão e o cliente reconecta, recebendo estado e transcript completos no novo handshake.

### Como medir payload e latência

Medições futuras da porta devem usar o mesmo harness e a mesma metodologia de [`perf-budgets.md`](perf-budgets.md), sempre mediana de 5 corridas na mesma máquina (e nenhuma medição desta tarefa deve ser citada como resultado):

- **Latência do socket**: request `ping` (`app:ping`) cronometrado por relógio monotônico na casca, 100 amostras ociosas e durante streaming; reportar **p50 e p95** por request/response. Meta proposta: p50 ≤ 2 ms e p95 ≤ 5 ms ociosos, com o socket local já estabelecido. Metas propostas não substituem o baseline: regressão frente ao baseline bloqueia.
- **Payload**: contar bytes UTF-8 de cada frame enviado/recebido, agrupados por método/evento (`stateChanged`, `selectedTranscriptChanged`, `terminalData`, etc.) e por tipo (`request`/`event`/`notification`), além do total por cenário (ocioso, streaming, terminal, paralelo). Verificar que `stateChanged` não repete `runtimeByWorkspace` quando inalterado e que `selectedTranscriptChanged` usa patch no streaming.
- **Streaming e coalescimento**: adaptar o harness de `apps/desktop/tests/perf/streaming-profile.spec.ts` (hoje Electron) para contar `sends` por canal no processo principal e bytes por push, usando o mesmo cenário seed de 120 mensagens de 2400 caracteres e burst de 150 pares `assistantDelta` + `sessionUpdated` (ou equivalente no `pi-core`). Medir `seedWallMs`, `streamWallMs`, pico de PSS e CPU; confirmar que, num intervalo de 50 ms, há no máximo um push de estado por janela suja (mais eventos discretos) e que o total de bytes de `stateChanged` no burst cai frente ao envio de estado completo por par.
- **Orçamentos de referência**: usar os alvos propostos em `perf-budgets.md` — `pi-core` aceitar ligações no socket em ≤ 300 ms; RAM ociosa ≤ 60 MB; CPU ociosa ≤ 0,1% de um núcleo; streaming, terminal e 3 threads paralelas ≤ baseline; bundle do renderer ≤ atual — e reportar 5 corridas antes/depois para qualquer PR que mexa em arranque, árvore de processos, renderer, terminal ou empacotamento Linux.

## 6. Mapa e teste de contrato

- [`protocol-map.json`](protocol-map.json): metadados do protocolo (`name`, `version`, `framing: "ndjson"`, `maxMessageBytes`) e a lista `channels` com uma entrada por canal (`key`, `channel`, `type`, `rpc`, `owner`), na ordem de `desktopIpc`.
- [`scripts/protocol-map.test.mjs`](../scripts/protocol-map.test.mjs): teste `node:test` que lê `desktopIpc` de `apps/desktop/contracts/ipc.ts`, valida o mapa e a tabela deste documento e falha em qualquer canal faltando, duplicado ou sobrando, imprimindo a contagem `136/136`.
