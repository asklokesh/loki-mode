// A wide change as spans of one trace. New file: trace/spans.ts reads the log of one run; these come from the events of a wide change.
import type { Span } from "../trace/spans.ts";
import type { WideEvent, WideRecord } from "./types.ts";

/** wide.scope, one wide.wave each, one wide.item per try and one wide.decision per person's act. Only names in trace/spans.ts ALLOWED_ATTRIBUTES are used. */
export function spansOfWide(_rec: WideRecord, _events: readonly WideEvent[]): Span[] { throw new Error("not built"); }
/** Sends the spans that this event closes to the sinks that are set (trace/send.ts sinksFor). Never throws and never waits. */
export function emitSpan(_rec: WideRecord, _e: WideEvent, _env?: NodeJS.ProcessEnv): void { throw new Error("not built"); }
