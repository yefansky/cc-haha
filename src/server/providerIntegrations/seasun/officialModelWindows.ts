// Official API model specifications, used only as TokenHub fallbacks.
// Provider catalog values and explicitly configured windows override these.
// https://developers.openai.com/api/docs/models
// https://api-docs.deepseek.com/api/list-models/
// https://docs.x.ai/developers/pricing
// https://huggingface.co/moonshotai/Kimi-K3.1-Pro
// https://huggingface.co/zai-org/GLM-5.2
// https://mimo.mi.com/docs/en-US/tokenplan/integration/cline
export const SEASUN_OFFICIAL_MODEL_WINDOWS: Readonly<Record<string, number>> = {
  'deepseek-v4.1-flash-1017': 1_048_576,
  'deepseek-v4-pro-0813': 1_048_576,
  'glm-5.2': 1_000_000,
  'kimi-k3.1-pro': 1_000_000,
  'mimo-v2.6-pro': 1_048_576,
  'grok-4.5': 500_000,
  'grok-4.6': 500_000,
  'grok-4.7': 500_000,
  'gpt-5.2': 400_000,
  'gpt-5.3-codex-spark': 128_000,
  'gpt-5.4-mini': 400_000,
  'gpt-5.4': 1_050_000,
  'gpt-5.5': 1_050_000,
  'gpt-5.6': 1_050_000,
  'gpt-5.6-sol': 1_050_000,
  'gpt-5.6-terra': 1_050_000,
  'gpt-5.6-luna': 1_050_000,
  'gpt-6-astra': 1_050_000,
  'gpt-6-sol': 1_050_000,
  'gpt-6-luna': 1_050_000,
  'gpt-6.1-sol': 1_050_000,
  'gpt-6.1-terra': 1_050_000,
  'gpt-6.2-astra': 1_050_000,
  'gpt-6.2-sol': 1_050_000,
}

// These models have separately published API input limits. Do not infer input
// limits from output capacity or assign them to unspecified models.
export const SEASUN_OFFICIAL_MAX_INPUT_TOKENS: Readonly<Record<string, number>> = {
  'gpt-6.2-astra': 922_000,
  'gpt-6.2-sol': 922_000,
}
