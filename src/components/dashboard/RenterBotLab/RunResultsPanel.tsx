"use client";

import { useQuery } from "convex/react";
import { api } from "../../../../convex/_generated/api";
import { RunTelemetry } from "./RunTelemetry";

const statusColor = (s: string) =>
  s === "pass"
    ? "text-emerald-400"
    : s === "fail"
      ? "text-red-400"
      : s === "flag"
        ? "text-amber-400"
        : "text-[#8b8fa3]";

export function RunResultsPanel({
  onOpenConversation,
  openingThreadId,
}: {
  onOpenConversation: (threadId: string) => void;
  openingThreadId?: string | null;
}) {
  const runs = useQuery(api.renter_bot_lab_actions.recentRuns, { limit: 20 });

  return (
    <div className="rounded-lg border border-white/10 bg-white/[0.03] p-4">
      <h2 className="mb-3 text-sm font-semibold text-[#e4e6eb]">
        Recent harness / Lab runs
      </h2>
      {!runs && <p className="text-sm text-[#8b8fa3]">Loading…</p>}
      {runs && runs.length === 0 && (
        <p className="text-sm text-[#8b8fa3]">
          No runs yet — start a test conversation above, or run a batch via
          the Convex dashboard/CLI (renter_bot_harness.runBatch).
        </p>
      )}
      <div className="space-y-2">
        {(runs ?? []).map((r) => (
          <details key={r._id} className="rounded-md border border-white/10 p-2">
            <summary className="cursor-pointer text-xs">
              <span className={`font-medium ${statusColor(r.overall_status)}`}>
                {r.overall_status.toUpperCase()}
              </span>{" "}
              <span className="text-[#8b8fa3]">
                {r.account_slug} · {r.triggered_by} ·{" "}
                {new Date(r.run_at).toLocaleString()}
              </span>
            </summary>
            <div className="mt-2 space-y-1 text-xs">
              {r.session_thread_id && (
                <button
                  type="button"
                  onClick={() => {
                    const threadId = r.session_thread_id;
                    if (threadId) onOpenConversation(threadId);
                  }}
                  disabled={openingThreadId === r.session_thread_id}
                  className="rounded bg-white/10 px-2 py-1 text-[#e4e6eb] hover:bg-white/20 disabled:opacity-50"
                >
                  {openingThreadId === r.session_thread_id ? "Opening conversation…" : "Open saved conversation"}
                </button>
              )}
              <p className="text-[#8b8fa3]">{r.model_id}{r.duration_ms != null ? ` · ${(r.duration_ms / 1000).toFixed(1)}s` : ""}{r.cost_usd != null ? ` · $${r.cost_usd.toFixed(4)}` : ""}{r.draft_evidence ? ` · ${r.draft_evidence.stage}` : ""}</p>
              <details className="rounded border border-white/10 p-2">
                <summary className="cursor-pointer text-[#b6bac7]">Model usage and tool calls</summary>
                <div className="mt-2">
                  <RunTelemetry tokenUsage={r.token_usage} toolStats={r.tool_stats} />
                </div>
              </details>
              {r.failure_reason && <p role="alert" className="rounded bg-red-300/5 p-2 text-red-200">Generation/review failure: {r.failure_reason}</p>}
              {r.generation_error&&<div role="note" aria-label="Generation failure" className="rounded bg-red-300/5 p-2 text-red-200">
                <p>Reply withheld: {r.generation_error.error_code} (HTTP {r.generation_error.http_status}). No model reply was approved.</p>
                {r.generation_error.request_id&&<p className="break-all">Request: {r.generation_error.request_id}</p>}
                {r.generation_error.output_diagnostics&&<><p>Output: {r.generation_error.output_diagnostics.object_type}; text {r.generation_error.output_diagnostics.text_status}; finish {r.generation_error.output_diagnostics.finish_reason??"unknown"}; {r.generation_error.output_diagnostics.step_count} steps / {r.generation_error.output_diagnostics.tool_call_count} tool calls.</p>
                  {[...r.generation_error.output_diagnostics.object_issues,...r.generation_error.output_diagnostics.text_issues].map((issue,i)=><p key={i}>Envelope {issue.field}: {issue.code}</p>)}
                </>}
              </div>}
              {r.draft_evidence?.stock.map((s, i) => <p key={i} className="text-[#8b8fa3]">Stock: {s.item} · {s.quantity} requested · {s.start_date}–{s.end_date} · {s.available === true ? "available" : s.available === false ? "unavailable" : "unknown"} · {s.free_units ?? "unknown"} free</p>)}
              {r.candidate_text && r.candidate_text === r.draft_text && <p className="text-[#8b8fa3]">Model candidate matched the reply accepted into the Lab chat.</p>}
              {r.candidate_text && r.candidate_text !== r.draft_text && <details className="rounded border border-amber-300/20 bg-amber-300/[0.03] p-2">
                <summary className="cursor-pointer text-amber-200">Model candidate before production guard</summary>
                <p className="mb-1 mt-2 text-[#8b8fa3]">Pre-guard model output. The Lab conversation uses the accepted reply below; guard decisions may correct or withhold this candidate.</p>
                <p className="whitespace-pre-wrap rounded bg-black/30 p-2">{r.candidate_text}</p>
              </details>}
              <p className="text-[#8b8fa3]">Reply accepted into the Lab conversation:</p>
              <p className="whitespace-pre-wrap rounded bg-black/30 p-2">
                {r.draft_text || "(empty)"}
              </p>
              <details className="rounded border border-amber-300/20 p-2">
                <summary className="cursor-pointer text-amber-200">Production guard decisions ({r.production_guard_flags?.length ?? 0})</summary>
                <div className="mt-2 space-y-1">
                  {(r.production_guard_flags?.length ?? 0) === 0 && <p className="text-[#8b8fa3]">No production guard flags were recorded for this turn.</p>}
                  {r.production_guard_flags?.map((raw, i: number) => {
                    const flag = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
                    const type = typeof flag.type === "string" ? flag.type : "Guard flag";
                    const severity = typeof flag.severity === "string" ? flag.severity : "";
                    const action = typeof flag.action === "string" ? flag.action : "";
                    const detail = typeof flag.detail === "string" ? flag.detail : "";
                    return <p key={i} className="text-amber-100">{type}{severity ? ` · ${severity}` : ""}{action ? ` · ${action}` : ""}{detail ? ` — ${detail}` : ""}</p>;
                  })}
                </div>
              </details>
              {(r.source_receipts || r.facts_claimed?.length) && <details className="rounded border border-white/10 p-2">
                <summary className="cursor-pointer text-[#8b8fa3]">Evidence used for this reply</summary>
                <pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-words rounded bg-black/30 p-2 text-[11px] text-[#c6c8d0]">{JSON.stringify({facts_claimed:r.facts_claimed ?? [],source_receipts:r.source_receipts ?? {}},null,2)}</pre>
              </details>}
              {r.rubric_results.map((res, i: number) => (
                <p key={i} className={statusColor(res.status)}>
                  {res.category}: {res.status} — {res.detail}
                </p>
              ))}
            </div>
          </details>
        ))}
      </div>
    </div>
  );
}
