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
  | { type: "terminal"; terminalId: string };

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

export type ToolCallUpdate = Partial<ToolCall> & Pick<ToolCall, "toolCallId">;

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

/** 預測的下一步提示（ACP unstable）。不持久化，也不進對話紀錄。 */
export interface PromptSuggestion {
  text: string;
}

export type SessionUpdate =
  | { sessionUpdate: "prompt_suggestions_update"; suggestions: PromptSuggestion[] }
  | { sessionUpdate: "user_message_chunk" | "agent_message_chunk" | "agent_thought_chunk"; content: ContentBlock; messageId?: string; parentToolUseId?: string }
  | ({ sessionUpdate: "tool_call" } & ToolCall)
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
}
