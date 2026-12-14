---
name: goga-workflow-yaml
description: Author and edit source workflow templates that adapt Goga pipelines to a project.
---

Use this guidance when the task concerns the project's workflow source; a folder attachment is only a locator. A question about a workflow is not a request to create a file or run a pipeline.

1. Establish which pipeline and workflow are meant in the current working copy. For creation use a new bare name under `.goga/workflows/<name>.yml`; for edits inspect the existing template and relevant pipeline stage IDs. Do not overwrite an unrelated file or change a shared pipeline to implement a local override.
2. Write one YAML mapping, not a two-document pipeline or a compiled graph. Workflow templates render with Jinja before YAML parsing. Preserve macros, loops, comments and conditionals; edit the source, not a rendered copy. An optional literal top-level `profile` selects a default profile.
3. Target existing pipeline stage IDs under `stages`, not their display titles. For example, if the base has stage ID `review`, use:

```yaml
stages:
  review:
    manual: true
    prompt: Check that the release notes describe the change.
```

A stage prompt adds project context. Stage skills augment base skills. Use `extend` to introduce a new stage rather than pretending it is an existing override. Check dependencies and template branches in the intended profile, not just YAML syntax. A missing ID can fail compilation.
4. Distinguish a design, a draft and an authorized edit. Follow the harness's normal file permissions and avoid overwriting unsaved edits. Report what was checked statically; rendering or runtime behavior is not verified unless actually checked. Do not launch a pipeline to answer a source question.
