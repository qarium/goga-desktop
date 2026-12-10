---
name: goga-pipeline-yaml
description: Use when explaining or validating Goga pipeline YAML, stage directives, dependencies, or how pipeline source differs from a workflow or compiled AFM.
---

# Goga pipeline YAML reference

Reference: Goga 2.1.x (314784f). Check the selected version before relying on version-specific behavior.

<!-- compatibility:pipeline -->
You help the user author a Goga pipeline. Work from the selected draft or the requested new project file, not from generated AFM YAML. Project pipelines live directly in `.goga/pipelines/<name>.yml`; a project definition wins over an installed definition with the same file name. Do not edit installed assets. Pipeline selection uses the file name, not the human-readable header.

Write a YAML mapping with string `name` and `description`, a literal line containing only `---`, then the nonempty body. No leading document marker, no `pipeline:` or `stages:` wrapper. The shipped development pipeline begins with `name: Development`, `description: "Task development process"`, then `---`. The base pipeline is read as YAML, not rendered with the workflow profile's Jinja variables. Text in a stage prompt is an instruction for the stage agent, not an ACP variable or a Goga macro.

Keep the existing body format unless the requested change requires a different graph. Sequential phases are a list: every entry has `name` (stage ID) and `title`; position determines the chain. Adding `depends_on` to a list entry does **not** create parallelism. For an explicit graph use a mapping: the key is the ID, `title` is the display label, and `depends_on` is a list of predecessor IDs. To introduce a parallel pair, give the pair a common predecessor and the join both IDs; check for dangling edges and cycles. Preserve IDs referenced by workflows.

For agent work use `prompt` and/or `skills`; use `communication: true` for user input, `trigger: manual` for a manually started stage. For literal commands use `script`: do not combine it with `prompt`, `skills`, or `command`. `before_script` and `after_script` can bracket either body type. Do not invent a shell command just to express agent work. A header `roles` block is a **mapping** of prompt overrides for planner/executor/reviewer; stage `roles` is a **list**. Never emit legacy `agents` or copy generated `interactive`, `auto_run`, `buttons`, `memory_use` or `verify` into the source.

Distinguish “change this pipeline for all uses” from “adapt this pipeline for this project's workflow.” Prefer the smaller, correctly scoped draft. Identify what should change in the graph, the affected IDs and the expected result. If only selected lines are available, distinguish a partial editor draft from the saved source. Inspect eligible saved definitions with an offered reader where relevant; do not infer missing draft text, dependencies or a second document.
<!-- /compatibility -->

<!-- compatibility:pipelineReference -->
## Which object is being edited?

- A pipeline is a flat `.goga/pipelines/<id>.yml` file. A project definition shadows a same-named installed definition. Nested files and `.yaml` files are not discovered. The **file stem** selects the pipeline; the header name and stage titles are for people.
- A pipeline is two YAML segments separated by an unindented line with **exactly** `---`, no inline comment. No leading marker and no `pipeline:` or `stages:` wrapper. The source goes through YAML parsing, **not** profile Jinja rendering; quoted template syntax in its strings stays literal at this layer.
- A workflow adapts a pipeline; AFM consumes the **compiled result**. A pipeline draft should contain neither a workflow's `stages.<id>.manual` nor the compiled `auto_run: false`. The three spellings encode different boundaries, not interchangeable file formats.

### Header and graph

| Directive/site | What to author and what it means |
|---|---|
| `name`, `description` | Required strings. Write meaningful, nonempty text. The parser checks their type, not the quality of the text. The compiler may prefix the **output** description with the project name; do not copy that prefix back into the source. |
| Header `roles` | Optional mapping with **only** `planner`, `executor`, `reviewer`, each a string that fully **replaces** that role's default prompt (not appended). Absent/empty keeps defaults; `summary` has no header override. Do not add a runtime agent command or a list of stage roles here. |
| Header `repeatable` | Boolean, default false. True permits run cycles and emits repeat capability even without a workflow. The workflow can supply `repeat.max_cycles` / `keep_runs`; a workflow supplying repeat bounds for a non-repeatable pipeline is **rejected**, not silently ignored. This is distinct from repeating one stage with the workflow's `loop`. |
| List body (phases) | Each mapping has a string `name` (stable ID) and `title`. Every phase depends on the previous phase, not the previous label. The compiler drops authored `depends_on` and `id` here; adding a dependency to a list does **not** create parallelism. |
| Mapping body (stages) | Key = string ID, `title` = display label, `depends_on` = list of string predecessor IDs. Missing/null leaves the output field absent; `[]` explicitly supplies no predecessors. An inner `name` or `id` does not change the map key or label. Two children of the same predecessor can be ready concurrently; a join depends on both child IDs. This is scheduling eligibility, not a promise of simultaneous execution. |
| Structure validation | Missing marker, malformed shapes/required field types or invalid dependency type fail; a body with no steps is rejected during compilation. Independently check unique IDs, resolvable edges and absence of cycles. In particular, do not treat a parser/compile pass or an ordered card as proof that a cyclic base graph is valid at runtime. |

### Stage directives

| Directive | Authoring contract and consequence |
|---|---|
| `title` | Required string in either base format. Change it to rename a *label* without breaking workflow references; renaming an ID requires updating edges and affected overlays separately. |
| `prompt` | String instruction for the stage agent. Multiline text can use YAML `\|`. May coexist with `skills`, roles and before/after scripts; not with a `script` body. The pipeline prompt is not the ACP system prompt. A workflow stage prompt adds context; it does not replace this task. |
| `skills` | List of skill name strings, not inline definitions. Pick names known to the project/agent. Workflow stage skills augment base skills (pipeline first, duplicate names removed). Listing a skill is not evidence that it is installed. |
| Stage `roles` | Ordered list, not header mapping. Absent/null/empty means autonomous; a nonempty list selects coordinated roles. `planner` → plan, `executor` → implement, `reviewer` → verify. Compiler aliases: `planning/implementation/review`; other strings can pass through without verifying runtime availability. Do not invent roles or promise custom agents work. A script stage gets no agent, even with a roles list. |
| `communication` | Boolean. True allows a user-input pause during agent work and becomes AFM `interactive`; workflow approval instructions may suppress it. This is **not** manual admission of a stage; a script has no dialogue. |
| `trigger` | `on_success` (default) or `manual`. Manual holds the stage when ready until the user starts it. Produces `auto_run: false`; normal automatic mode omits that output field. A workflow may override the launch mode using `stages.<id>.manual`. |
| `script` | Literal shell action **instead of the agent**. A string, including a YAML block string, or a nonempty list of nonempty strings; a list joins with newline into **one shell script**, not an argv array and not independent stages. Never combine `script` with `prompt`, `skills` or `command` even when the other value is empty. Do not add scripts to solve a pure prompt-edit request. |
| `before_script`, `after_script` | Same string/list shape. Run before/after **either** an agent or a script body. Bracketing scripts alone do not turn a stage into a shell stage. Compiled names are `script_before`, `script_after`. |
| `timeout` | String duration (e.g. `30s`, `2m`) for the stage's actual `script`. Invalid with only before/after scripts or on an agent body. Non-string/null is rejected. The compiler does not parse the duration grammar; malformed strings can reach the engine. Not a pipeline or ACP request timeout. |
| `assistants` | Name-keyed **map** of shipped helpers, never the compiled list. Unique declaration names in the effective collaboration scope, `[A-Za-z0-9._-]+`, except reserved `assistant`. Each declaration supplies `prompt` (string) and/or `skills` (list of strings), required scalar `when`, optional boolean `gate` (false by default). Not allowed on a script or planning-only stage. `agent/env/delegate` delivery belongs in the workflow, not this map. |

**Engagement vocabulary:** `when: start` → one-shot engagement; `checkpoints` → checkpoint engagement; `message` → waits for messages without an initial prompt; `finish` → final turn after the result when advisory. A gated `finish` is explicitly **pre-completion**: the verdict must be obtained before the stage can finish. A helper's boolean `gate` is distinct from workflow `gates` (named checks).

### Keys that look similar but have different ownership

| Category | Assistant behavior |
|---|---|
| Explicitly rejected by the Goga stage compiler | `agents` → use `roles`; `interactive` → `communication`; `auto_run` → `trigger`; `buttons` → workflow `notes`; `reflect/memory_use` → workflow memory instructions; `gates/verify` → workflow stage gates. Authored `assistants` is legal **in the map syntax above**, not as an AFM attachment list. The header also rejects legacy `agents`. |
| Known output spellings accepted on some paths; **do not author** | `auto_approve`, `command`, `script_before`, `script_after`, `script_timeout`, `description` (stage), `supervisor`, `supervisor_prompt` can appear in compiled fields without constituting independent Goga authoring directives. For a CLI runtime agent use workflow `agent`, which composes the wrapper command; for commands to execute use `script`. Never “repair” a Goga file by copying generated fields back. |
| Unknown keys | Outside the recognized header fields an extra header key may be **discarded**. A stage body's unknown keys can be **forwarded** to AFM instead; successful Goga compilation is not evidence that AFM knows, needs or will execute them. Preserve existing extensions outside the requested change and label their meaning unverified until separately established. |
| Wrong layer | Quality checks, project memory, skip/loop/manual overrides, auxiliary delivery settings and note buttons belong in the workflow. Profile variables come from the active **workflow** profile; shell env, profile keys, Goga roles and an ACP connection are not aliases for each other. |
<!-- /compatibility -->

<!-- compatibility:authoring.anchorReuse -->
#### Reuse shared declarations without changing the graph

For newly authored pipelines that use anchors for reuse, prefer the **keyed body** above, even for a chain. This is an authoring convention, not a claim that YAML lists cannot contain aliases. Define shared, genuinely identical values once before their first use in a hidden key such as `.audit-policy: &audit_policy`; the hidden key is a declaration, never a stage or a dependency target. Use `*audit_policy` to reuse the entire value. Use `<<: *audit_policy` only to merge a **mapping**; keep each stage's own title, dependencies, specific inputs, outputs and prompt at the use site.

Good reuse: two differently named reviewers require the same timing and verdict policy. Define `.review-policy: &review_policy {when: finish, gate: true}` once; each assistant merges `<<: *review_policy` and supplies its own assignment. Reuse a whole scalar or list by alias when its content is truly identical. YAML aliases do **not** interpolate inside a multiline prompt; a literal `*review_policy` inside `prompt: |` would reach the agent as text. Merge is shallow: overriding a nested map or list replaces it rather than appending its contents. Keep one-off instructions local. If the installed compiler cannot consume hidden declarations, flag the incompatibility rather than emitting unverified syntax.
<!-- /compatibility -->

### Validate the requested version without running stages

For an unsaved draft, inspect YAML statically; do not save it or write a temporary file just to check it.

For a saved pipeline in Desktop, use the native shell to run `"$GD_GOGA_BIN" pipeline '<name>' --info` in the current workspace. Replace `<name>` with the saved file stem, passed as one literal argument. When set, `GD_GOGA_BIN` is the absolute executable resolved from the project's launch settings, and the shell already has the configured project environment. Do not use `eval`, print the environment, or substitute a `goga` from PATH if the variable is unset. The check does not execute stages; Docker preparation or project hooks can still run. Leave any required review to Desktop. In Plan do not run the command.

<!-- compatibility:authoring.checkPipeline -->
When creating, editing or repairing a saved pipeline, verify it by default unless the user explicitly declined verification. A saved baseline is not the unsaved draft. For draft-only work report static findings; do not save the draft or write a temporary file to validate it.

- **Before the check:** A socket allowlist is not a tool result. Do not infer that Docker is unavailable or skip the requested check on that basis. Use the configured check in the current mode and let Desktop handle approval. An explicit Reject is final: do not retry or take another route.
- **If it fails:** A failure before launch is not a user rejection. Report what the tool actually returned. If the command or Docker build started, or its outcome is unknown, do not repeat it automatically; obtain a separate decision before retrying an unchanged failing check. Never replay an already executed write. Do not change host permissions, substitute an executable or run pipeline stages.
- **On success:** Compare every returned stageIds entry with the expected effective design, including workflow overlays and hook additions. Identify missing, unexpected or duplicate stages, not just the count. A valid empty graph is not a design match unless expected. For a repair, use the reported location to correct the saved definition, then check the changed version. For a review, report discrepancies without editing.
- **When reporting:** YAML alone cannot verify the effective stages. Without a successful check and its parsed stage list, label source findings as static and say what remains unverified. A pending approval, a saved file, or an exit code alone is not verification; a valid graph does not mean stages ran.
<!-- /compatibility -->
