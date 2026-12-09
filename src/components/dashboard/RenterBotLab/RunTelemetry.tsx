"use client";

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonRecord
    : null;
}

function compactJson(value: unknown, limit = 1800): string {
  try {
    const json = JSON.stringify(value, null, 2);
    if (json.length <= limit) return json;
    return `${json.slice(0, limit)}\n… truncated for display`;
  } catch {
    return String(value);
  }
}

function countLabel(value: unknown, label: string): string | null {
  return typeof value === "number" ? `${value.toLocaleString()} ${label}` : null;
}

export function RunTelemetry({
  tokenUsage,
  toolStats,
}: {
  tokenUsage?: unknown;
  toolStats?: unknown;
}) {
  const usage = asRecord(tokenUsage);
  const stats = asRecord(toolStats);
  const calls = Array.isArray(stats?.calls)
    ? stats.calls.map(asRecord).filter((call): call is JsonRecord => call !== null)
    : [];
  const tokenParts = usage
    ? [
        countLabel(usage.prompt, "prompt tokens"),
        countLabel(usage.completion, "response tokens"),
        countLabel(usage.cached, "cached tokens"),
      ].filter((part): part is string => part !== null)
    : [];
  const toolSummary = stats
    ? [
        countLabel(stats.total, "tool calls"),
        countLabel(stats.errors, "errors"),
      ].filter((part): part is string => part !== null)
    : [];

  if (tokenParts.length === 0 && toolSummary.length === 0 && calls.length === 0) {
    return <p className="text-[#8b8fa3]">No token or tool-call telemetry was recorded for this turn.</p>;
  }

  return (
    <div className="space-y-2">
      <p className="text-[#b6bac7]">
        {tokenParts.length ? `Tokens: ${tokenParts.join(" · ")}` : "Tokens: not reported"}
        {toolSummary.length ? ` · Tools: ${toolSummary.join(" · ")}` : " · Tools: none reported"}
      </p>
      {calls.length > 0 && (
        <div className="space-y-1">
          {calls.map((call, index) => (
            <details key={typeof call.call_id === "string" ? call.call_id : `${String(call.name)}-${index}`} className="rounded border border-white/10 p-2">
              <summary className="cursor-pointer">
                <span className={call.error === true ? "text-red-200" : "text-[#e4e6eb]"}>
                  {typeof call.name === "string" ? call.name : "Unnamed tool"}
                </span>{" "}
                <span className="text-[#8b8fa3]">{call.error === true ? "· failed" : "· completed"}</span>
              </summary>
              <p className="mt-2 text-[#8b8fa3]">Arguments</p>
              <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-black/30 p-2">{compactJson(call.args ?? {})}</pre>
              {call.result !== undefined && (
                <>
                  <p className="mt-2 text-[#8b8fa3]">Result</p>
                  <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded bg-black/30 p-2">{compactJson(call.result)}</pre>
                </>
              )}
            </details>
          ))}
        </div>
      )}
    </div>
  );
}
