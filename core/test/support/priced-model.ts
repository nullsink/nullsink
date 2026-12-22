import { pricedModels } from "../../src/cost";

// Provider contract tests need a real rate card, but no particular model release. Sync can retire ids;
// keep exercising the current pricebook and fail explicitly if it loses an entire required provider.
export function requiredPricedModel(provider: string): string {
  const model = pricedModels().find((model) => model.provider === provider);
  if (!model) throw new Error(`provider contract tests require a priced ${provider} model`);
  return model.id;
}
