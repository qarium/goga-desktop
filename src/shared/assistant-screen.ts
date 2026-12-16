import { z } from "zod";
import { projectNavigationSkillId } from "./assistant-screen-skill-ids";
import type { MessageKey } from "./locale-packs.generated";

/** Public navigation identifiers only. Neither a file locator nor arbitrary renderer text. */
const routes = ["home", "overview", "project", "launch", "settings", "project-settings", "processes",
  "topics", "terminal", "build", "context-runs", "context-preparation", "demonstration", "changes", "commits"] as const;
const routeSkills = {
  home:"home", overview:"project", project:"run", launch:"pipeline-launch", settings:"settings",
  "project-settings":"project-settings", processes:"processes", topics:"topics", terminal:"terminal", build:"build",
  "context-runs":"runs", "context-preparation":"workspace-preparation", demonstration:"demonstration",
  changes:"changes", commits:"commits",
} satisfies Record<typeof routes[number],string>;
type Destinations = Readonly<Record<string,readonly [label:MessageKey, skill:string]>>;
const projectSections:Destinations = {
  launch:["project.launch","project-settings-launch"], config:["project.configuration","project-settings-config"],
  image:["project.image","project-settings-image"], specifications:["project.usages","project-settings-usages"],
  history:["project.history","project-settings-history"], tools:["project.tools","project-settings-tools"],
  // Historical links to the source editors now open the Processes workspace.
  workflows:["project.workflows","processes"], pipelines:["project.pipelines","processes"], profiles:["project.profiles","processes"],
};
const appSections:Destinations = {
  workspace:["general.generalTab","settings-general"], config:["general.configuration","settings-config"],
  terminal:["general.terminal","settings-terminal"], demonstrations:["general.demonstrationTab","settings-demonstration"],
  assistants:["assistant.settingsTab","settings-assistants"], profiles:["general.profiles","settings-profiles"],
};
const viewNames = ["schema","yaml","board","table","connections","accounts","skills"] as const;
const processViews:Destinations = { schema:["processesWorkspace.schema","processes"], yaml:["processesWorkspace.yaml","processes"] };
const topicsViews:Destinations = { board:["topics.board","topics"], table:["topics.table","topics"] };
const assistantViews:Destinations = {
  connections:["assistant.settingsConnections","settings-assistants-connections"],
  accounts:["assistant.settingsAccounts","settings-assistants-accounts"],
  skills:["assistant.settingsSkills","settings-assistants-skills"],
};
function sections(screen:string):Destinations {
  return screen === "settings" ? appSections : screen === "project-settings" ? projectSections : {};
}
function views(screen:string,section?:string):Destinations {
  if (screen === "settings" && section === "assistants") return assistantViews;
  if (!section && screen === "processes") return processViews;
  if (!section && screen === "topics") return topicsViews;
  return {};
}
export const assistantScreenContextSchema = z.strictObject({
  screen:z.enum(routes), section:z.string().max(24).optional(), view:z.enum(viewNames).optional(),
}).refine(({screen,section,view})=>
  (section === undefined || Object.hasOwn(sections(screen),section)) &&
  (view === undefined || Object.hasOwn(views(screen,section),view)));
export type AssistantScreenContext = z.infer<typeof assistantScreenContextSchema>;

/** Renderer navigation may know more than the public vocabulary. Keep the closest known parent. */
export function assistantScreenContext(screen:string, section?:string, view?:string):AssistantScreenContext|undefined {
  const knownSection = section !== undefined && Object.hasOwn(sections(screen),section) ? section : undefined;
  const parsed = assistantScreenContextSchema.safeParse({
    screen, ...(knownSection && {section:knownSection}),
    ...(section === knownSection && view && Object.hasOwn(views(screen,knownSection),view) && {view}),
  });
  return parsed.success ? parsed.data : undefined;
}
export function assistantScreenMetadata(ctx:AssistantScreenContext) {
  const {screen,section,view} = assistantScreenContextSchema.parse(ctx);
  const target = view ? views(screen,section)[view][1] : section ? sections(screen)[section][1] : routeSkills[screen];
  // The project shell is shared across its routes; Home and personal Settings do not render it.
  const relatedSkills = ["goga-ui-" + target];
  if (screen !== "home" && screen !== "settings") relatedSkills.push(projectNavigationSkillId);
  return {screen, ...(section && {section}), ...(view && {view}), relatedSkills};
}
export function assistantScreenPlace({screen,section,view}:AssistantScreenContext, t:(k:MessageKey)=>string):string {
  const base=t(screen === "processes" ? "shell.processes" : `assistant.route.${screen}`);
  return [base, ...(section ? [t(sections(screen)[section][0])] : []),
    ...(view ? [t(views(screen,section)[view][0])] : [])].join(" / ");
}
export const publicAssistantScreens:AssistantScreenContext[] = routes.flatMap(screen=>
  [undefined,...Object.keys(sections(screen))].flatMap(section=>
    [undefined,...Object.keys(views(screen,section))].map(view=>assistantScreenContext(screen,section,view)!)));
export const assistantProjectSection = (section:string) => Object.hasOwn(projectSections,section);
