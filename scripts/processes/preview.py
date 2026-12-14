"""Read stdin, compile with stock Goga. Executed only by Desktop's constrained
worker. Source buffers are file-like in memory; the compiler never receives a
path in a repository. No registry, executable pipeline, hooks or launch API.
"""

from copy import deepcopy
import sys
import os
import json
import re
from dataclasses import asdict, is_dataclass, replace
from pathlib import Path

# -I -S ignores all site startup, PYTHONPATH, cwd and user site packages.
# The only dependencies are the versioned, packaged pure modules.
sys.path.insert(0, str(Path(__file__).resolve().parent / "modules"))
import yaml
from jinja2 import nodes
from goga.pipeline.compiler.compile_flow import (
    compile_flow, _assistant_namespace, _effective_overrides, _embed_extend_stages,
    _expand_loops, _is_assistant_declaration, _pipeline_declaration_index,
    _remove_skipped_stages, _strict_validate_extend_refs, _strict_validate_stage_names,
)
from goga.pipeline.order_stages import order_stages
from goga.pipeline.compiler.parse_dsl import StructuralError, parse_dsl
from goga.pipeline.workflow.load_workflow import _peek_literal_profile
from goga.pipeline.workflow.resolve_activation import resolve_activation
from goga.pipeline.workflow.resolve_profile import resolve_profile
from goga.pipeline.workflow.render_workflow import render_workflow, _RENDER_ENVIRONMENT
from goga.pipeline.workflow.parse_workflow import parse_workflow
from goga.pipeline.workflow.workflow_assistant import WorkflowAssistant


class TextBuffer:
    def __init__(self, value):
        self.value = value

    def read_text(self):
        return self.value

    def write_text(self, value):
        # Native compile_flow writes a serialized flow; this preview needs
        # its returned model only. No persistent or temporary file.
        return len(value)

    def exists(self):
        return self.value is not None

    def __truediv__(self, _name):
        return self

    def __str__(self):
        return "selected document"


def plain(value):
    if is_dataclass(value):
        return plain(asdict(value))
    if isinstance(value, dict):
        return {str(k): plain(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [plain(x) for x in value]
    if hasattr(value, "value"):
        return plain(value.value)
    return value


def problem(exc, phase):
    detail = str(exc)
    spaces = {
        "render": "workflow",
        "workflow-yaml": "rendered-workflow",
        "compile": "composition",
        "pipeline": "pipeline",
        "profile": "profile",
    }
    diag = {"phase": phase, "space": spaces.get(phase, phase), "message": detail}
    line = re.search(r"(?:at |^|\s)line (\d+)", detail) or None
    if line:
        diag["line"] = int(line.group(1))
    else:
        # A native validator may hide the PyYAML message from its human
        # summary. Recover only the actual mark, never guess a template line.
        cause = exc
        while cause is not None and phase in ("pipeline", "workflow-yaml", "profile"):
            mark = getattr(cause, "problem_mark", None)
            if mark is not None:
                diag["line"] = mark.line + 1
                break
            cause = cause.__context__
    return diag


def _unbound_attachments(workflow, parsed):
    """Only surviving references outside the genuine 2.1.6 declaration namespace.

    Use the pinned compiler's own expansion map, not suffix matching: adjacent
    stages may themselves be called stage-1, and skipped stages emit no copies.
    No plugin, provider or authoring directory is ever inspected.
    """
    _, fmt, body = parsed
    steps = deepcopy(body.steps)
    _strict_validate_extend_refs(steps, workflow)
    _embed_extend_stages(steps, workflow, fmt)
    _strict_validate_stage_names(steps, workflow)
    _remove_skipped_stages(steps, workflow, fmt)
    effective = _effective_overrides(workflow)
    expanded, ids = _expand_loops(steps, fmt, effective)
    pipeline_decls, owned = _pipeline_declaration_index(expanded, ids)
    namespace = _assistant_namespace(workflow, pipeline_decls)
    unbound = []
    for stage, actual_ids in ids.items():
        w = effective.get(stage)
        for entry in (w.assistants or {}).values() if w else ():
            # A pipeline declaration can only attach to its own stage. A name
            # already owned by another stage cannot become a catalog entry
            # through an overlay without a real collision: keep that error.
            if (not _is_assistant_declaration(entry) and entry.skip is not True
                    and entry.name not in owned and entry.name not in namespace):
                ref = {"stage": stage, "name": entry.name}
                if actual_ids != [stage]:
                    ref["stageIds"] = list(actual_ids)
                unbound.append(ref)
    return unbound


def structural_flow(text, parsed, workflow):
    """Strict by default. Project only the still-unbound data on failure."""
    def compile(w):
        return compile_flow(TextBuffer(text), TextBuffer(None), workflow=w)[1]

    try:
        return compile(workflow), []
    except StructuralError:
        if workflow is None or not any(stage.assistants for stage in workflow.stages.values()):
            raise
        unbound = _unbound_attachments(workflow, parsed)
        if not unbound:
            raise

    # Two different in-memory documents are intentional. The *validation-only*
    # witness makes the stock compiler check all applicable rules on the actual
    # attachment (when, gate, script/planning body, actual overrides, etc.).
    # No command, prompt, skill or provider is invented, and none of this
    # witness's content, including a hypothetical team, is ever returned.
    witness = dict(workflow.assistants)
    omitted = {}
    for ref in unbound:
        name = ref["name"]
        witness[name] = WorkflowAssistant(name=name, skills=[])
        omitted.setdefault(ref["stage"], set()).add(name)
    compile(replace(workflow, assistants=witness))

    # The only flow sent to the UI is the ordinary native compilation of the
    # genuine authored documents minus those unbound references. Keep known
    # attachments and their fields intact. Rendered source remains verbatim.
    stages = dict(workflow.stages)
    for name, keys in omitted.items():
        original = stages[name]
        stages[name] = replace(original, assistants={
            key: entry for key, entry in original.assistants.items() if entry.name not in keys
        })
    return compile(replace(workflow, stages=stages)), unbound


def _literal_line_runs(source):
    """Conservative source locations, not a reverse rendering of the template.

    Inspect only direct Output children in Goga's own parsed template. Literal
    text nested in an if/for/macro is never a write address, even when its
    current rendering exactly matches the source. Verify Jinja's start line
    against the original text; whitespace-trimmed/partial control lines lose.
    """
    normalized = source.replace("\r\n", "\n")
    # Jinja treats lone CR as a new line; the source editor indexes LF/CRLF.
    # Do not accidentally address identical text in a different branch.
    if "\r" in normalized:
        return []
    lines = normalized.split("\n")
    marked = set()
    for output in _RENDER_ENVIRONMENT.parse(source).body:
        if not isinstance(output, nodes.Output):
            continue
        for part in output.nodes:
            if not isinstance(part, nodes.TemplateData):
                continue
            for i, chunk in enumerate(part.data.split("\n"), part.lineno - 1):
                if i >= len(lines):
                    break
                raw = lines[i]
                if "{%" in raw or "{#" in raw or not chunk:
                    continue
                # A complete literal line, or a literal field prefix before
                # inline {{ scalar }} expressions (retain the SOURCE values).
                if raw == chunk or (
                    chunk.strip() and raw.startswith(chunk + "{{") and
                    re.fullmatch(r"(?:\{\{[^{}]*\}\}[^{}]*)+", raw[len(chunk):])
                ):
                    marked.add(i)
    runs = []
    for i in sorted(marked):
        if runs and runs[-1][1] == i:
            runs[-1][1] = i + 1
        else:
            runs.append([i, i + 1])
    return runs


def main(req):
    r = {
        "status": "ready",
        "stages": [],
        "renderedWorkflow": None,
        "profileName": None,
        "profileSource": None,
        "appliedWorkflow": None,
        "completeness": "static-no-hooks",
        "engineVersion": "2.1.6",
    }
    phase = "profile"
    workflow = None
    if req["workflowText"] is not None:
        try:
            source = req["workflowText"]
            lit = _peek_literal_profile(source)
            active = resolve_activation(req.get("profile"), req.get("envProfile"), lit)
            data = {}
            if active is not None:
                r["profileName"] = active
                r["profileActivation"] = (
                    "explicit"
                    if req.get("profile", "")
                    else (
                        "environment"
                        if (req.get("envProfile") or "").strip()
                        else "workflow"
                    )
                )
                if active != req.get("profileDocName"):
                    return {"needsProfile": active}
                raw = req.get("profileText")
                if raw is None:
                    raise ValueError("Profile not found: " + active)
                r["profileSource"] = req["profileOrigin"]
                # Resolve untrusted draft as the native engine would validate
                # a project file; home profiles additionally cross JSON.
                data = resolve_profile(active, TextBuffer(raw), {}).data
                if req["profileOrigin"] == "home":
                    json.dumps(data)
            phase = "render"
            rendered = render_workflow(
                source, data, source_name=req["workflowName"] + ".yml"
            )
            r["renderedWorkflow"] = rendered
            phase = "workflow-yaml"
            workflow = parse_workflow(rendered)
            if "{%" in source or "{#" in source:
                r["workflowLiteralLines"] = _literal_line_runs(source)
            r["appliedWorkflow"] = req["workflowName"]
        except Exception as exc:
            r["diagnostic"] = problem(exc, phase)
            r["status"] = "error"
            return r
    try:
        parsed_pipeline = parse_dsl(req["pipelineText"])
    except Exception as exc:
        r["status"] = "error"
        r["diagnostic"] = problem(exc, "pipeline")
        return r
    try:
        r["baseStageIds"] = [step.name for step in parsed_pipeline[2].steps]
        flow, unbound = structural_flow(req["pipelineText"], parsed_pipeline, workflow)
        r["stages"] = [
            {
                "id": s.id,
                "title": s.name,
                "type": "script" if "script" in s.fields else "agent",
                "dependsOn": s.depends_on or [],
                "fields": plain(s.fields),
            }
            for s in order_stages(flow.stages)
        ]
        if unbound:
            r["deferredAssistants"] = unbound
        if flow.prompt is not None:
            r["pipelinePrompt"] = flow.prompt
    except Exception as exc:
        r["status"] = "error"
        r["diagnostic"] = problem(exc, "compile")
    return r


if __name__ == "__main__":
    import resource

    resource.setrlimit(resource.RLIMIT_CPU, (8, 10))
    request = json.load(sys.stdin)
    print(json.dumps(main(request), ensure_ascii=True))
