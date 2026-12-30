export interface AEnv {
  AI?: Ai;
  /** The AI Gateway every model call goes through; empty: straight to Workers AI (src/ai-gateway.ts). */
  AI_GATEWAY_ID?: string;
  DB: D1Database;
  FILES: R2Bucket;
  BROWSER?: Fetcher;
  /** The platform Worker (service binding): page data and documents, read like a browser would. */
  PLATFORM: Fetcher;
  PLAY_ORIGIN: string;
  CREATOR_ORIGIN: string;
  /** Workers AI model id (default in model.ts). */
  ASSISTANT_MODEL?: string;
  /** The model asked when the first is at its limit (default in agent.ts). */
  ASSISTANT_FALLBACK_MODEL?: string;
  /** Model calls a minute the assistant allows itself per model (default store.MODEL_RPM). */
  ASSISTANT_MODEL_RPM?: string;
  /** "off" (default), "low", "medium", "high": the model's own reasoning before it answers. */
  ASSISTANT_THINKING?: string;
}
export interface Origins { play: string; creator: string }
