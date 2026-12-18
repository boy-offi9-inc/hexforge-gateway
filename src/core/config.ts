import "dotenv/config";
import { z } from "zod";
import { loadCustomAiProviders, type CustomAiProvider } from "../providers/ai-providers.file.js";

const envSchema = z.object({
  PORT: z.coerce.number().default(8080),
  // Localhost by default: this Gateway can run adb shell, write/delete
  // files and rebuild APKs - binding every interface with auth off was an
  // unsafe default (SAFETY.md documents it as exactly that). Explicit
  // ALLOW_REMOTE=true opts into network exposure; startup refuses remote
  // exposure while auth is effectively off (ALLOW_REMOTE + no auth = exit,
  // not a warning), because a silently exposed high-trust API is the one
  // mistake this service must never make quietly.
  HOST: z.string().default("127.0.0.1"),
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),

  // Off by default - this Gateway has always trusted whoever can reach it
  // (adb shell, filesystem write/delete, rebuilding APKs), which is fine
  // for a local single-user tool but not once it's reachable beyond
  // localhost. Set AUTH_ENABLED=true and API_KEYS once that's the case -
  // see core/auth.ts.
  // Strict string parsing, not z.coerce.boolean(): Boolean("false") is
  // true, so AUTH_ENABLED=false in .env would silently ENABLE auth.
  AUTH_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  // Comma-separated list of accepted keys, so more than one person/device
  // can have their own (and you can revoke one without rotating all of them).
  API_KEYS: z.string().optional(),

  // Hostnames the apkmcp SSRF guard may reach even though they resolve to
  // private/loopback/CGNAT addresses - MT Manager on a phone lives exactly
  // there (LAN 192.168.x or Tailscale 100.x). Comma-separated, e.g.
  // HEXFORGE_URL_GUARD_ALLOWED_HOSTS is NOT used - the key is
  // URL_GUARD_ALLOWED_HOSTS="100.94.205.121,myphone.local".
  // Empty by default: the guard blocks private ranges unless a host is
  // explicitly named here.
  URL_GUARD_ALLOWED_HOSTS: z.string().optional(),

  // Bind host for traffic-capture recording proxies (private roadmap 4A).
  // Loopback by default for the same reason HOST is: a capture proxy is a
  // listening socket. A non-loopback bind is refused while auth is off -
  // same rule the gateway itself enforces, mirrored for sessions.
  CAPTURE_PROXY_HOST: z.string().default("127.0.0.1"),

  SUPABASE_URL: z.string().url().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),

  // "local" (default): workspaces/knowledge never touch Supabase, even if
  // SUPABASE_URL is set - useful while iterating solo, or on a device
  // where Supabase reachability is flaky (mobile/Termux). "supabase":
  // restores the old behavior (Supabase primary, local storage as a
  // runtime-failure fallback) - switch to this once there's a real reason
  // to share state across devices/users, e.g. once a web interface exists.
  STORAGE_BACKEND: z.enum(["local", "supabase", "postgres"]).default("local"),
  // Required when STORAGE_BACKEND=postgres - Neon, RDS, or any Postgres
  // reachable over its connection string. Enforced below so a postgres
  // backend without one fails at boot, not on the first query.
  DATABASE_URL: z.string().optional(),

  // Any built-in name below, or a provider name from AI_PROVIDERS_PATH -
  // which is why this is a free string validated after the file loads
  // rather than a fixed enum.
  AI_PROVIDER: z.string().default("anthropic"),
  ANTHROPIC_API_KEY: z.string().optional(),
  ANTHROPIC_MODEL: z.string().default("claude-sonnet-5"),
  GROQ_API_KEY: z.string().optional(),
  GROQ_MODEL: z.string().default("llama-3.3-70b-versatile"),
  GEMINI_API_KEY: z.string().optional(),
  GEMINI_MODEL: z.string().default("gemini-2.0-flash"),
  // Ollama covers both local and cloud models through the same /api/chat
  // endpoint - which one you get depends only on OLLAMA_MODEL (cloud
  // models are named like "gpt-oss:120b-cloud") and whether
  // OLLAMA_API_KEY is set (required for cloud, irrelevant for local).
  OLLAMA_BASE_URL: z.string().default("http://localhost:11434"),
  OLLAMA_MODEL: z.string().default("llama3.3"),
  OLLAMA_API_KEY: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().default("gpt-5.4-mini"),
  DEEPSEEK_API_KEY: z.string().optional(),
  // deepseek-chat/deepseek-reasoner (the names most docs still show) were
  // deprecated 2026-07-24 - deepseek-v4-flash/deepseek-v4-pro are current.
  DEEPSEEK_MODEL: z.string().default("deepseek-v4-flash"),
  XAI_API_KEY: z.string().optional(),
  XAI_MODEL: z.string().default("grok-4-6"),
  MISTRAL_API_KEY: z.string().optional(),
  // "-latest" is a Mistral-maintained alias that follows their current
  // recommended model, rather than a specific version that goes stale.
  MISTRAL_MODEL: z.string().default("mistral-large-latest"),
  // Generic escape hatch for anything else speaking the OpenAI Chat
  // Completions shape: LM Studio (default port shown below), llama.cpp's
  // server, vLLM, text-generation-webui, OpenRouter, etc. No default
  // model - it varies entirely by what you're running, so it's required
  // when AI_PROVIDER=openai-compatible.
  OPENAI_COMPATIBLE_BASE_URL: z.string().default("http://localhost:1234/v1"),
  OPENAI_COMPATIBLE_API_KEY: z.string().optional(),
  OPENAI_COMPATIBLE_MODEL: z.string().optional(),

  // File of named custom providers (see providers/ai-providers.file.ts).
  // Optional - when set, every entry joins AI_PROVIDER's switch and can be
  // selected per call. A file that fails validation fails the whole boot,
  // same as a bad .env would.
  AI_PROVIDERS_PATH: z.string().optional(),

  MCP_RUNTIME_MODE: z.enum(["local", "remote"]).default("local"),

  // Comma-separated plugin names (matching plugins/installed/<name>/) to
  // load. Unset = load every plugin found under plugins/installed/.
  PLUGINS_ENABLED: z.string().optional(),

  // Local directory where per-workspace agent output (decompiled sources,
  // logs, etc.) gets written. Created automatically if missing.
  // Default OUTSIDE the repo tree: run output must never be able to land inside a git checkout
  WORKSPACES_ROOT: z.string().default("./.hexforge/workspaces"),

  // Opt-in "PC-side APK MCP": a folder you can drop an .apk into instead
  // of typing its full path for every tool call. Unset (the default)
  // disables the watcher entirely - it moves whatever you drop here into
  // a workspace's own directory, which is enough of an active side effect
  // that it shouldn't happen unless asked for. See docs/INBOX.md.
  APK_INBOX_DIR: z.string().optional(),
  // Poll-based, not fs.watch() - see inbox-watcher.ts's file comment for
  // why (fs.watch's inotify backing is genuinely unreliable on Android's
  // filesystem, which is this project's own primary environment, and
  // this only ever needs to notice a new file within a second or two).
  APK_INBOX_POLL_MS: z.coerce.number().default(1000),

  // Local file-backed persistence - used as the storage backend when
  // Supabase isn't configured at all, and as a fallback when Supabase
  // *is* configured but a call fails at runtime (offline, DNS failure,
  // etc). See providers/local-storage.provider.ts.
  DATA_DIR: z.string().default("./data"),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error("❌ Invalid environment configuration:", parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const config = parsed.data;

if (config.STORAGE_BACKEND === "postgres" && !config.DATABASE_URL) {
  console.error(
    "\u274c Invalid environment configuration: STORAGE_BACKEND=postgres requires DATABASE_URL.",
  );
  process.exit(1);
}

// Loaded eagerly so a malformed file fails the boot exactly like a bad .env
// does, with an error naming the offending entry.
export const BUILTIN_AI_PROVIDERS = [
  "anthropic",
  "groq",
  "gemini",
  "ollama",
  "openai",
  "deepseek",
  "xai",
  "mistral",
  "openai-compatible",
] as const;

export const customAiProviders: CustomAiProvider[] = config.AI_PROVIDERS_PATH
  ? loadCustomAiProviders(config.AI_PROVIDERS_PATH)
  : [];

// A typo in AI_PROVIDER would otherwise only surface as a 502 on the first
// completion, long after boot.
if (
  !(BUILTIN_AI_PROVIDERS as readonly string[]).includes(config.AI_PROVIDER) &&
  !customAiProviders.some((entry) => entry.name === config.AI_PROVIDER)
) {
  const names = [...BUILTIN_AI_PROVIDERS, ...customAiProviders.map((entry) => entry.name)].join(
    ", ",
  );
  console.error(
    `\u274c AI_PROVIDER is not a known provider. Available: ${names}. (The unrecognized value is in AI_PROVIDER in .env - not echoed here to keep config values out of logs.)`,
  );
  process.exit(1);
}

export const apiKeys = new Set(
  (config.API_KEYS ?? "")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean),
);

// AUTH_ENABLED=true with no actual keys configured would lock everyone
// out including you, since there'd be nothing a request could match -
// treat that as still-open (with a startup warning, see index.ts) rather
// than silently bricking every route.
export const isAuthEffectivelyEnabled = config.AUTH_ENABLED && apiKeys.size > 0;

// Hostnames exempt from the apkmcp SSRF guard's private-address refusal
// (see core/config.ts URL_GUARD_ALLOWED_HOSTS). MT Manager on a phone is
// the intended use: its address is LAN or Tailscale-private by nature.
export const urlGuardAllowedHosts = (config.URL_GUARD_ALLOWED_HOSTS ?? "")
  .split(",")
  .map((h) => h.trim())
  .filter(Boolean);

export const isSupabaseConfigured = !!config.SUPABASE_URL && !!config.SUPABASE_SERVICE_ROLE_KEY;

export const isAiConfigured = (() => {
  switch (config.AI_PROVIDER) {
    case "anthropic":
      return !!config.ANTHROPIC_API_KEY;
    case "groq":
      return !!config.GROQ_API_KEY;
    case "gemini":
      return !!config.GEMINI_API_KEY;
    case "ollama":
      // No key required for local models; OLLAMA_API_KEY is only needed
      // for cloud models, which is the user's call via OLLAMA_MODEL. We
      // can't verify the local server is actually reachable without a
      // network call, so "configured" just means "selected".
      return true;
    case "openai":
      return !!config.OPENAI_API_KEY;
    case "deepseek":
      return !!config.DEEPSEEK_API_KEY;
    case "xai":
      return !!config.XAI_API_KEY;
    case "mistral":
      return !!config.MISTRAL_API_KEY;
    case "openai-compatible":
      // No key required (most local servers don't check one) but a model
      // name is, since there's no sensible default across different servers.
      return !!config.OPENAI_COMPATIBLE_MODEL;
    default:
      // A file provider name selected via AI_PROVIDER counts as configured
      // once the file loaded - there's nothing else to check per entry.
      return customAiProviders.some((entry) => entry.name === config.AI_PROVIDER);
  }
})();
