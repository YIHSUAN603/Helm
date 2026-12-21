import "./AgentMark.css";

export function AgentMark({ agentId }: { agentId?: string | null }) {
  const mark = agentId === "claude-code" || agentId === "codex" ? agentId : "generic";
  return <span className="agent-mark" data-agent-mark={mark} aria-hidden="true" />;
}
