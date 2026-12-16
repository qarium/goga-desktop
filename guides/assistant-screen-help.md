# Built-in screen help

The first badge in the composer identifies the current Desktop screen. Expand the badge for its public navigation identifiers and the related help IDs. It does not expose form values, the active file, the current account, or the reason a control is disabled. It cannot be removed. Other attachments retain their own preview and removal rules.

Each article describes visible controls, including localised labels, availability, what an action changes, and where a similarly named control behaves differently. The list below maps each article to its source. For example, in Processes the disk icon on a YAML document saves that file; the icon in the workspace toolbar applies to the changed documents together. The badge alone does not say which documents are dirty.

Opening the panel, inspecting a badge, or switching screens does not call a model. The next message contains compact screen metadata, not a copy of this manual. A relevant UI question can use the shipped skill for the current or another screen. A project or custom skill is not an authority on what Desktop controls do. Reading help is an additional source of information, not a different chat mode. Available tools and file permissions stay exactly as they were; the assistant can still work with files whenever the current chat ordinarily allows it.

Project pages additionally reference one shared navigation guide: the topic selector in the header selects a working context; the Topics tab opens the board or table. The same guide covers repository action icons, section tabs and the Git controls. A question about opening Changes or Commits differs from one about acting inside those views. Home and personal Settings do not advertise a project header in their badges.

## Reference and maintenance

| Screen reference | Source |
| --- | --- |
| Home | [goga-ui-home](../resources/assistant/skills/goga-ui-home/SKILL.md) |
| Shared project navigation | [goga-ui-project-navigation](../resources/assistant/skills/goga-ui-project-navigation/SKILL.md) |
| Project | [goga-ui-project](../resources/assistant/skills/goga-ui-project/SKILL.md) |
| Processes | [goga-ui-processes](../resources/assistant/skills/goga-ui-processes/SKILL.md) |
| Terminal | [goga-ui-terminal](../resources/assistant/skills/goga-ui-terminal/SKILL.md) |
| Settings assistants connections | [goga-ui-settings-assistants-connections](../resources/assistant/skills/goga-ui-settings-assistants-connections/SKILL.md) |
| Topics | [goga-ui-topics](../resources/assistant/skills/goga-ui-topics/SKILL.md) |
| Changes | [goga-ui-changes](../resources/assistant/skills/goga-ui-changes/SKILL.md) |
| Commits | [goga-ui-commits](../resources/assistant/skills/goga-ui-commits/SKILL.md) |
| Demonstration | [goga-ui-demonstration](../resources/assistant/skills/goga-ui-demonstration/SKILL.md) |
| Workspace preparation | [goga-ui-workspace-preparation](../resources/assistant/skills/goga-ui-workspace-preparation/SKILL.md) |
| Pipeline launch | [goga-ui-pipeline-launch](../resources/assistant/skills/goga-ui-pipeline-launch/SKILL.md) |
| Build | [goga-ui-build](../resources/assistant/skills/goga-ui-build/SKILL.md) |
| Runs | [goga-ui-runs](../resources/assistant/skills/goga-ui-runs/SKILL.md) |
| Run | [goga-ui-run](../resources/assistant/skills/goga-ui-run/SKILL.md) |
| Settings | [goga-ui-settings](../resources/assistant/skills/goga-ui-settings/SKILL.md) |
| Settings general | [goga-ui-settings-general](../resources/assistant/skills/goga-ui-settings-general/SKILL.md) |
| Settings config | [goga-ui-settings-config](../resources/assistant/skills/goga-ui-settings-config/SKILL.md) |
| Settings terminal | [goga-ui-settings-terminal](../resources/assistant/skills/goga-ui-settings-terminal/SKILL.md) |
| Settings demonstration | [goga-ui-settings-demonstration](../resources/assistant/skills/goga-ui-settings-demonstration/SKILL.md) |
| Settings assistants | [goga-ui-settings-assistants](../resources/assistant/skills/goga-ui-settings-assistants/SKILL.md) |
| Settings assistants accounts | [goga-ui-settings-assistants-accounts](../resources/assistant/skills/goga-ui-settings-assistants-accounts/SKILL.md) |
| Settings assistants skills | [goga-ui-settings-assistants-skills](../resources/assistant/skills/goga-ui-settings-assistants-skills/SKILL.md) |
| Settings profiles | [goga-ui-settings-profiles](../resources/assistant/skills/goga-ui-settings-profiles/SKILL.md) |
| Project settings | [goga-ui-project-settings](../resources/assistant/skills/goga-ui-project-settings/SKILL.md) |
| Project settings launch | [goga-ui-project-settings-launch](../resources/assistant/skills/goga-ui-project-settings-launch/SKILL.md) |
| Project settings config | [goga-ui-project-settings-config](../resources/assistant/skills/goga-ui-project-settings-config/SKILL.md) |
| Project settings image | [goga-ui-project-settings-image](../resources/assistant/skills/goga-ui-project-settings-image/SKILL.md) |
| Project settings usages | [goga-ui-project-settings-usages](../resources/assistant/skills/goga-ui-project-settings-usages/SKILL.md) |
| Project settings history | [goga-ui-project-settings-history](../resources/assistant/skills/goga-ui-project-settings-history/SKILL.md) |
| Project settings tools | [goga-ui-project-settings-tools](../resources/assistant/skills/goga-ui-project-settings-tools/SKILL.md) |

The Processes Schema and YAML views share one article. The Topics Board and Table views do likewise. Preferences and project settings use distinct namespaces. An old project settings link for pipelines, workflows or profiles refers to Processes, not to global profile settings.

When changing the interface, update its article, check both interface languages and the control's actual handler (including disabled and read-only states). Have someone other than the author verify the result. Update the registry and regenerate the checked-in snapshot with `node scripts/assistant-skill-source.mjs` if its canonical sources change. The route and catalogue tests check that every supported destination resolves to a shipped skill. Real UI checks complement, but do not replace, the control inventory and code review.
