export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image" | "audio"; data: string; mimeType: string; uri?: string }
  | { type: "resource"; resource: { uri: string; mimeType?: string } & ({ text: string } | { blob: string }) }
  | { type: "resource_link"; uri: string; name: string; title?: string; description?: string; mimeType?: string; size?: number };

export type ToolKind =
  | "read" | "edit" | "delete" | "move" | "search" | "execute"
  | "think" | "fetch" | "switch_mode" | "other";

export type ToolCallStatus = "pending" | "in_progress" | "completed" | "failed";

export type ToolCallContent =
  | { type: "content"; content: ContentBlock }
  | { type: "diff"; path: string; oldText: string | null; newText: string }
  | { type: "terminal"; terminalId: string }
  /** 這個工具呼叫操作的 session（通常是子 agent）；只供顯示，不代表擁有關係或狀態。 */
  | { type: "session"; sessionId: string };

export interface ToolCallLocation {
  path: string;
  line?: number;
}

/** Claude adapter 放在 _meta.claudeCode 的 subagent 資訊；其他 agent 不會有。 */
export interface ToolOrigin {
  toolName?: string;
  parentToolUseId?: string;
}

export interface ToolCall extends ToolOrigin {
  toolCallId: string;
  title: string;
  kind?: ToolKind;
  status?: ToolCallStatus;
  content?: ToolCallContent[];
  locations?: ToolCallLocation[];
  rawInput?: unknown;
  rawOutput?: unknown;
  /** 在背景啟動：completed 只代表啟動完成，不代表工作結束。 */
  background?: true;
}

export type ToolCallUpdate = Partial<ToolCall> & Pick<ToolCall, "toolCallId"> & {
  /** 轉接器以 `_meta.terminal_*` 回報的指令輸出（見 terminalOutput.ts）。 */
  terminal?: TerminalEvent[];
};

export interface TerminalExit {
  code: number | null;
  signal: string | null;
}

/** `replace` 為 true 是整段快照（terminal_output），否則附加（terminal_output_delta）。 */
export type TerminalEvent = { terminalId: string } & ({ data: string; replace: boolean } | { exit: TerminalExit });

export interface PlanEntry {
  content: string;
  priority: "high" | "medium" | "low";
  status: "pending" | "in_progress" | "completed";
}

export interface AvailableCommand {
  name: string;
  description: string;
  input?: { hint: string };
}

interface NamedOption {
  name: string;
  description?: string;
}

interface ConfigChoice extends NamedOption {
  value: string;
}

interface ConfigGroup {
  group: string;
  name: string;
  options: ConfigChoice[];
}

export type ConfigOption = NamedOption & { id: string; category?: string } & (
  | { type: "select"; currentValue: string; options: ConfigChoice[] | ConfigGroup[] }
  | { type: "boolean"; currentValue: boolean }
);

export interface SessionModeState {
  currentModeId: string;
  availableModes: (NamedOption & { id: string })[];
}

export interface UsageCost {
  amount: number;
  currency: string;
}

/** 子 agent 的前景工作狀態；`state` 與 `stopReason` 是開放列舉，未知值原樣保留。 */
export interface SubagentWorkState {
  state: string;
  stopReason?: string;
  error?: string;
}

/** 除了 sessionId 都是 patch：省略＝不變、null＝清除。 */
export interface SubagentUpdate {
  sessionId: string;
  title?: string | null;
  description?: string | null;
  capabilities?: { cancel: boolean } | null;
  state?: SubagentWorkState | null;
  cwd?: string | null;
}

/** 預測的下一步提示（ACP unstable）。不持久化，也不進對話紀錄。 */
export interface PromptSuggestion {
  text: string;
}

export type SessionUpdate =
  | ({ sessionUpdate: "subagent_update" } & SubagentUpdate)
  | {
    sessionUpdate: "session_message"; messageId: string;
    senderSessionId?: string | null; recipientSessionId?: string | null; content?: ContentBlock[] | null;
  }
  | { sessionUpdate: "session_message_chunk"; messageId: string; content: ContentBlock }
  | { sessionUpdate: "compaction_update"; compactionId: string; status: string; summary?: ContentBlock[] | null; error?: string | null }
  | { sessionUpdate: "compaction_summary_chunk"; compactionId: string; content: ContentBlock }
  | { sessionUpdate: "notice"; severity: string; title: string; description?: string }
  | { sessionUpdate: "prompt_suggestions_update"; suggestions: PromptSuggestion[] }
  | { sessionUpdate: "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk"; content: ContentBlock; messageId?: string; parentToolUseId?: string }
  | ({ sessionUpdate: "tool_call" } & ToolCall & Pick<ToolCallUpdate, "terminal">)
  | ({ sessionUpdate: "tool_call_update" } & ToolCallUpdate)
  | { sessionUpdate: "plan"; entries: PlanEntry[] }
  | { sessionUpdate: "available_commands_update"; availableCommands: AvailableCommand[] }
  | { sessionUpdate: "current_mode_update"; currentModeId: string }
  | { sessionUpdate: "config_option_update"; configOptions: ConfigOption[] }
  | { sessionUpdate: "session_info_update"; title?: string | null; updatedAt?: string | null }
  | { sessionUpdate: "usage_update"; used: number; size: number; cost?: UsageCost };

export type PermissionOptionKind = "allow_once" | "allow_always" | "reject_once" | "reject_always";

export interface PermissionOption {
  optionId: string;
  name: string;
  /** Quick approval must match a known PermissionOptionKind explicitly. */
  kind: string;
}

export interface PermissionRequest {
  sessionId: string;
  toolCall: ToolCallUpdate;
  options: PermissionOption[];
}

export type PermissionOutcome = { outcome: "selected"; optionId: string } | { outcome: "cancelled" };

export type StopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";

export interface AgentAuthMethod extends NamedOption {
  id: string;
}

export interface InitializeResult {
  protocolVersion: number;
  agentCapabilities: {
    loadSession?: boolean;
    promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
    sessionCapabilities?: { list?: object; resume?: object; close?: object; fork?: object };
    mcpCapabilities?: { http?: boolean; sse?: boolean };
    /** 支援 `quota/status` 與 `quota/status_update`（unstable）。 */
    quota?: object;
  };
  agentInfo?: { name: string; version: string; title?: string };
  authMethods: AgentAuthMethod[];
}

export interface NewSessionResult {
  sessionId: string;
  modes?: SessionModeState;
  configOptions?: ConfigOption[];
}

export interface PromptResult {
  stopReason: StopReason | "unknown";
  /** 轉接器回報的本輪輸出 token 數（ACP PromptResponse.usage.outputTokens，沒回報就沒有）。 */
  outputTokens?: number;
}
