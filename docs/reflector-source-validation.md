# Reflector supporting-observation citation preflight

The reflector exposes two tools in one sequential agent loop:

1. `validate_supporting_observation_ids` checks exact membership of IDs collected for an intended reflection batch against the current active observations.
2. `record_reflections` remains the authoritative writer and independently validates every submitted support ID and reflection content before accumulating a reflection.

The preflight is read-only guidance. It does not choose evidence, judge whether an observation semantically supports a reflection, correct or alias an ID, authorize only a validated subset, modify coverage, or create reflection IDs. The extension continues to compute each reflection ID as `hashId(content)`. A finished recording may cite a different set from preflight when every actual ID is active and semantically appropriate.

Invalid model-facing feedback reports the total invalid count, displays at most the first eight IDs, sanitizes control characters and backticks, and truncates each displayed ID to 64 characters. At the reflector's model-conversion boundary, failed validator results are replaced with bounded code-owned content and details while retaining tool-result identity fields. This covers argument-schema rejection by agent-core without replaying raw arguments or generated content. Precise proposed IDs remain only in the bounded model-facing validator response; outer errors, runtime status, and debug logs use a code-owned reason and count.

A failed validation is correctable in the same reflector loop. A successful validation remains pending until `record_reflections` accepts at least one nonempty proposal; a valid duplicate also consumes it. An empty or fully rejected recording call does not. Using validation without finishing a recording makes the pass noncommittable, including when an earlier reflection was accumulated.

Any proposal rejected by the authoritative recorder for an inactive support ID or invalid single-line content latches a recording-contract failure. Later correction does not make partial accumulated reflections committable in that pass. Direct valid recording without preflight remains compatible. Calling no tools remains a deliberate no-reflection result.

Stream/provider errors, aborts, and turn/output exhaustion take precedence over recording-contract classification and throw typed reflector errors. Terminal evidence is latched across every completed assistant response: later validator correction, recording, or normal stop cannot erase an earlier error, abort, length response, or configured turn-limit exhaustion. Provider error text retained for diagnosis is control-sanitized and bounded. A failed pass appends no `om.reflections.recorded` entry, advances no reflection coverage, and cannot start same-pass dropper maintenance. Reflection citation preflight is separate from observer progress and compaction coverage.
