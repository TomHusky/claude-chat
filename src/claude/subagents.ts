import { isSubagentId, SubagentOutput, SubagentResult } from "../shared";

export const SUBAGENT_TAIL_BYTES = 256 * 1024;
const MAX_REPORT_CHARS = 50_000;

function assistantText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((part) => part?.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n\n");
}

export function subagentResult(value: unknown): SubagentResult | undefined {
  if (typeof value !== "object" || value === null) return;
  const { agentId, status, content } = value as { agentId?: unknown; status?: unknown; content?: unknown };
  if (!isSubagentId(agentId)) return;
  if (status === "async_launched" || status === "remote_launched") return { id: agentId, background: true };
  if (status !== "completed") return;
  const report = assistantText(content);
  return {
    id: agentId,
    background: false,
    report: report.length > MAX_REPORT_CHARS ? report.slice(0, MAX_REPORT_CHARS) + "\n…（输出已截断）" : report,
  };
}

/** Subagent transcripts also contain tool output and thinking. Display only its assistant prose. */
export function subagentTranscriptOutput(
  records: Iterable<{ type?: string; message?: { content?: unknown; stop_reason?: string } }>,
): SubagentOutput {
  const messages: string[] = [];
  let completed = false;
  for (const entry of records) {
    if (entry?.type !== "assistant") continue;
    const text = assistantText(entry.message?.content).trim();
    if (text) messages.push(text);
    const stop = entry.message?.stop_reason;
    completed = !!text && (stop === "end_turn" || stop === "stop_sequence");
  }
  const text = messages.join("\n\n");
  return {
    text: text.length > MAX_REPORT_CHARS ? "（仅显示最近的输出）\n\n" + text.slice(-MAX_REPORT_CHARS) : text,
    completed,
  };
}
