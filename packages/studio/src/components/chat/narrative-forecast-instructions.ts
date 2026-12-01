export function buildNarrativeForecastSelectionInstruction(
  forecastId: string,
  branchId: string,
  language: "zh" | "en",
): string {
  return language === "zh"
    ? `请调用 select_narrative_branch，选择推演 ${forecastId} 的 ${branchId}。只保存候选计划，不修改正文、大纲或正史状态。`
    : `Call select_narrative_branch for ${branchId} in forecast ${forecastId}. Save only the candidate plan; do not modify prose, outlines, or canonical state.`;
}

export function buildNarrativeForecastRecheckInstruction(
  forecastId: string,
  language: "zh" | "en",
): string {
  return language === "zh"
    ? `请调用 get_narrative_forecast，重新核验推演 ${forecastId} 是否已经过期。`
    : `Call get_narrative_forecast for forecast ${forecastId} and report whether it is stale.`;
}
