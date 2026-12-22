// Keep the model and its independent billing expectations together when a model retires.
// Public USD per million tokens equals microdollars per token. Do not derive these from prices.json.
export const OPENAI_MODEL = "gpt-5.1";
export const OPENAI_RATES = { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0, cacheWrite1h: 0 } as const;
