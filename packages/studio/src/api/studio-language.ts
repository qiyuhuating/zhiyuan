import { createBuiltInWorkProfileRegistry, loadAvailableAgentSkills, mergeActivatedSkillGuidance, resolveProfileSkillActivations } from "@actalk/inkos-core";

// -- Studio server language (read per request from the project config's `language`) --
export type StudioLanguage = "zh" | "en";

export function normalizeStudioLanguage(value: unknown): StudioLanguage {
  return value === "en" ? "en" : "zh";
}

export function pick(lang: StudioLanguage, zh: string, en: string): string {
  return lang === "en" ? en : zh;
}

export async function resolveStudioProfileSkills(
  root: string,
  profileId: string,
  options: {
    readonly includeRecommended?: boolean;
    readonly extraSkillIds?: ReadonlyArray<string>;
  } = {},
) {
  const available = await loadAvailableAgentSkills({ projectRoot: root });
  const profiles = createBuiltInWorkProfileRegistry(root);
  const profileSkills = resolveProfileSkillActivations(
    available.skills,
    profiles.require(profileId),
    { includeRecommended: options.includeRecommended },
  );
  const extras = (options.extraSkillIds ?? []).flatMap((id) => {
    const skill = available.skills.find((candidate) => candidate.id === id);
    return skill ? [{ skill, resources: [] }] : [];
  });
  return mergeActivatedSkillGuidance(profileSkills, extras);
}
