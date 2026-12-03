import legacyGuidance from "../../../resources/assistant/guidance.json";
import pipelineGuidance from "../../../resources/assistant/pipeline-guidance.generated.json";
import source from "../../../resources/assistant/pipeline-authoring.generated.json";
import editing from "../../../resources/assistant/pipeline-editing.json";
import { assistantCatalogDocumentKind, type AssistantPrompt } from "../../shared/assistant";

const guidance = { ...legacyGuidance, ...pipelineGuidance };
const creationSections = ["interview", "stages", "topology", "delivery"] as const;
const editingSections = ["edit", "feature-design", "review"] as const;
export const pipelineAuthoringSections = [...creationSections, ...editingSections] as const;
type Section = typeof pipelineAuthoringSections[number];
const pages = { ...source.sections, ...editing.sections } satisfies Record<Section, string[]>;
const { storage, handoff, assistantRouting } = source.contract;
const sectionText = (section: Section) => {
  const [title, ...body] = pages[section];
  const rule = section === "interview" ? storage : section === "delivery" ? handoff
    : section === "stages" || section === "review" ? assistantRouting : "";
  return [title, ...(rule ? ["", rule] : []), ...body].join("\n") + "\n";
};

export const pipelineAuthoringReference = {
  pipelineSyntax: guidance.pipeline,
  guide: creationSections.map(sectionText).join(""),
};

/** Keep every tool result below the adapters' output truncation threshold. */
export function readPipelineAuthoringSection(section: Section = "interview") {
  return {
    section, sections: [...pipelineAuthoringSections], guide: sectionText(section),
    ...(section === "interview" && { pipelineSyntax: pipelineAuthoringReference.pipelineSyntax }),
  };
}

/** A catalog can also be used to edit or explain an existing file. Let the
 * model route by intent; no language-specific classifier or interview state. */
export function pipelineAuthoringPolicy(prompt: AssistantPrompt, lookup: boolean,
  capabilities: { create?: boolean; inspect?: boolean } = {},
) {
  const pipelineCatalog = assistantCatalogDocumentKind(prompt.intent) === "pipeline";
  const pipelineSource = prompt.draftRef?.kind === "pipeline" ||
    prompt.attachments.some(({kind}) => kind === "pipeline" || kind === "pipeline.path");
  if (!pipelineCatalog && !pipelineSource && prompt.intent !== "project.pipelines.help")
    return lookup ? guidance["authoring.pipelineRouter"] : "";
  const newPipelineEditor = prompt.intent === "project.document.create" &&
    prompt.attachments.some(({ kind }) => kind === "pipeline");
  const existingPipelineEditor = prompt.intent === "project.document" &&
    (prompt.draftRef?.kind === "pipeline" || prompt.attachments.some(({ kind }) => kind === "pipeline" || kind === "pipeline.path"));
  const inlineCreationGuide = newPipelineEditor || (pipelineCatalog && !lookup);
  return [
    guidance["authoring.newPipeline.scope"],
    // Deliver the minimum design method even before (or without) a guide lookup.
    guidance["authoring.newPipeline.design"],
    guidance["authoring.newPipeline.schemeReview"],
    !inlineCreationGuide && storage,
    !inlineCreationGuide && handoff,
    !inlineCreationGuide && assistantRouting,
    inlineCreationGuide
      ? pipelineAuthoringReference.guide
      : lookup ? guidance["authoring.newPipeline.lookup"] : "",
    guidance["authoring.editPipeline.scope"],
    lookup ? guidance["authoring.editPipeline.lookup"]
      : (pipelineCatalog || existingPipelineEditor) ? editingSections.map(sectionText).join("\n") : "",
    guidance["authoring.newPipeline.resume"],
    // The selected turn mode qualifies even a fully inlined guide.
    prompt.autonomous ? guidance["authoring.newPipeline.autonomous"] : guidance["authoring.newPipeline.interview"],
    prompt.autonomous ? guidance["authoring.editPipeline.autonomous"] : guidance["authoring.editPipeline.interview"],
    capabilities.create ? guidance["authoring.newPipeline.approvedDelivery"] : "",
    capabilities.inspect ? guidance["authoring.checkPipeline"] : "",
  ].filter(Boolean).join("\n\n");
}
