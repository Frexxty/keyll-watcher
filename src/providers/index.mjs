import { createAnthropicProvider } from "./anthropic.mjs";
import { createElevenLabsProvider } from "./elevenlabs.mjs";
import { createBedrockProvider } from "./bedrock.mjs";
import { createGcpProvider } from "./gcp.mjs";
import { createOpenAIProvider } from "./openai.mjs";
import { createOpenRouterProvider } from "./openrouter.mjs";
import { createResendProvider } from "./resend.mjs";
import { createXaiProvider } from "./xai.mjs";

/** The provider named by KEYLL_PROVIDER. */
export function createProvider(config) {
  if (config.provider === "resend") return createResendProvider(config);
  if (config.provider === "anthropic") return createAnthropicProvider(config);
  if (config.provider === "openai") return createOpenAIProvider(config);
  if (config.provider === "openrouter") return createOpenRouterProvider(config);
  if (config.provider === "elevenlabs") return createElevenLabsProvider(config);
  if (config.provider === "xai") return createXaiProvider(config);
  if (config.provider === "bedrock") return createBedrockProvider(config);
  return createGcpProvider(config);
}
