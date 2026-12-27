// Modified from @arcanedesk/spell-compiler (Apache-2.0): vendored contracts and added hostModuleId + feature content support.
import { SPELL_AUTOMATION_COMPILER_VERSION, semanticHash } from "../contracts/semantics.mjs";
import { checkSpellBindings } from "../contracts/bindings.mjs";
import { normalizeCleanRoomPackaging, importCleanRoomContent } from "./spell-automation-cleanroom.mjs";

const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

/** Bind caller-owned presentation and target identity to a compiled plan.
 * Does not load a source pack, run hooks or mutate the plan or source document.
 */
export function bindSpellPlan(item, plan, {
  documentIdentity,
  packaging = {},
  resourceBindings,
  hostModuleId,
} = {}) {
  if (
    plan?.compilerVersion !== SPELL_AUTOMATION_COMPILER_VERSION
    || plan?.emissionMode !== "clean-room"
    || plan?.contentReference?.identifier !== plan?.definitionId
  ) {
    throw new Error("Incompatible or invalid spell plan");
  }
  if (item?.system?.identifier !== plan.definitionId) {
    throw new Error(`Definition ${plan.definitionId} cannot compile Item ${item?.system?.identifier}`);
  }
  if (resourceBindings !== undefined) {
    const check = checkSpellBindings(plan, resourceBindings, documentIdentity?._id);
    if (!check.valid) {
      throw new Error(`Invalid spell bindings: ${check.errors.map(error => error.code).join(", ")}`);
    }
  }
  const cleanRoomPackaging = normalizeCleanRoomPackaging(packaging, { hostModuleId });
  const content = importCleanRoomContent(item, plan.contentReference, {
    hostModuleId,
    isFeature: plan.contract?.kind === "feat",
  });
  const {
    compilerVersion, definitionId, definitionHash, sourceMode, emissionMode,
    support, emission, acceptance, contract, contentReference: _contentReference,
    semanticHash: cleanRoomSemanticHash, executionPlanHash,
    runtimeProfile, runtimeProfileVersion, runtimeProfileHash, ...compiled
  } = clone(plan);
  // Preserve the historical compilation shape and field order for internal builds.
  return {
    compilerVersion, definitionId, definitionHash, sourceMode, emissionMode,
    support, emission, acceptance, contract, content,
    contentHash: semanticHash(content),
    semanticHash: cleanRoomSemanticHash, executionPlanHash,
    runtimeProfile, runtimeProfileVersion, runtimeProfileHash,
    documentIdentity: clone(documentIdentity ?? {}),
    packaging: cleanRoomPackaging, provenance: {}, ...compiled,
    ...(resourceBindings === undefined ? {} : { resourceBindings: clone(resourceBindings) }),
  };
}
