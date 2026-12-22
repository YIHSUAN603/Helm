import claudeCodeMark from "../../assets/claude-code-mark.png";
import codexMark from "../../assets/codex-mark.png";
import "./AgentMark.css";

// Product icons published by Anthropic and OpenAI on Visual Studio Marketplace.
// https://marketplace.visualstudio.com/items?itemName=Anthropic.claude-code
// https://marketplace.visualstudio.com/items?itemName=OpenAI.chatgpt
const brandMarks = {
  "claude-code": claudeCodeMark,
  codex: codexMark,
};

export function AgentMark({ agentId }: { agentId?: string | null }) {
  if (agentId === "claude-code" || agentId === "codex") {
    return (
      <img
        className="agent-mark"
        data-agent-mark={agentId}
        src={brandMarks[agentId]}
        alt=""
        aria-hidden="true"
        draggable={false}
      />
    );
  }

  return <span className="agent-mark" data-agent-mark="generic" aria-hidden="true" />;
}
