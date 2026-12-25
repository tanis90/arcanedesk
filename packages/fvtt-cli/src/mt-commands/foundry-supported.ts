/**
 * Standard-Foundry commands available through the shared typed SDK actions.
 * `page-eval` is handled separately through `debugEval` and is not a direct
 * runtime action, so it is intentionally absent here.
 */
export type SupportedDirectAction =
  | "contentSearch"
  | "sceneRead"
  | "sceneApply"
  | "actorRead"
  | "actorCreate"
  | "actorEdit"
  | "actorGrantItems"
  | "actorAdvance"
  | "advancementPlan"
  | "compendiumBrowse"
  | "conditionsSet"
  | "imageApply"
  | "staticContext"
  | "playContext"
  | "executeAction"
  | "worldInfo";
