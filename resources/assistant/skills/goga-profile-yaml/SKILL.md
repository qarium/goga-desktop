---
name: goga-profile-yaml
description: Create or edit project-local Goga profile data consumed by workflow templates.
---

A project profile is one YAML mapping in `.goga/profiles/<name>.yml`. It supplies the workflow template's Jinja context; it is not a shell environment file, a pipeline, an agent connection or a workflow stage list.

- Identify the intended workflow and read the relevant template expressions when needed. Derive key names, nesting and scalar types from their actual consumers. Do not invent mandatory keys. For a template testing `checks.enabled`, for example:

```yaml
checks:
  enabled: true
```

- For a new profile use a bare unused name in the current project or topic; when editing, preserve existing unrelated keys and comments and limit the change to the requested value. Project profiles take precedence over personal profiles of the same name. Do not read or modify the user's home profiles for a project change.
- Profile activation uses an explicit CLI selection, then the GOGA_PROFILE environment setting, then the workflow's literal top-level profile default. Editing a profile is not the same as activating it. Check the intended workflow under the intended profile, especially conditionals that can omit a stage override.
- Do not request, copy or reveal private values. A catalog badge reveals only the folder path, not its contents or permissions. Respect the ordinary harness mode and any read restrictions. If only redacted keys or a partial draft are available, do not guess omitted values or replace the whole file. Offer a minimal YAML change or describe the missing evidence. Do not start a pipeline or claim runtime validation from inspecting YAML alone.
