import { AuthStorage, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { config } from "../config.js";

/** Worker roles the orchestrator can dispatch to. */
export type Role = "coder" | "reviewer" | "triager";

/**
 * Shared auth + model registry, anchored to our single data dir so credentials
 * (incl. the subscription OAuth token written by `npm run login`) and any custom
 * models persist on the one mounted volume. Pi also falls back to standard env
 * API keys (OPENAI_API_KEY, …) when present.
 */
export const authStorage = AuthStorage.create(config.authPath);
export const modelRegistry = ModelRegistry.create(authStorage, config.modelsPath);

/**
 * Resolve a Pi model from a spec. A spec is either a bare model id (uses the
 * default AI_PROVIDER) or "provider:model" to pin a provider for that role —
 * e.g. "gpt-5.5" or "deepseek:deepseek-v4-pro".
 */
export function resolveModel(spec: string) {
  const idx = spec.indexOf(":");
  const provider = idx === -1 ? config.aiProvider : spec.slice(0, idx);
  const modelId = idx === -1 ? spec : spec.slice(idx + 1);
  const model = modelRegistry.find(provider, modelId);
  if (!model) {
    throw new Error(`Unknown model "${provider}:${modelId}" — not in Pi's registry. Add it to models.json or pick a known id.`);
  }
  return model;
}
