export type OpenCodeBundledSkill = Readonly<{
  id: string;
  description: string;
  when: string;
  dependencies: readonly Readonly<{ id: string; when: string }>[];
  relatedSources?: readonly ("pipeline-catalog" | "pipeline-file" | "workflow-catalog" | "profile-catalog" | "git-conflict")[];
  content: string;
  sha256: string;
}>;
export const openCodeSkillRegistryAsset: "skills/registry.json";
export const openCodeSkillLimits: Readonly<{ count: number; screenCount: number; screenBodyBytes: number; assetBytes: number; bodyBytes: number }>;
export function isOpenCodeSkillAsset(relative: unknown): boolean;
export function parseOpenCodeSkillAssets(assets: ReadonlyMap<string,Buffer>): readonly OpenCodeBundledSkill[] | undefined;
export function readOpenCodeSkillTree(root: string): Promise<{
  assets: ReadonlyMap<string,Buffer>;
  skills: readonly OpenCodeBundledSkill[];
} | undefined>;
