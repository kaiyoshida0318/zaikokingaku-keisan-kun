import { createClient } from "@supabase/supabase-js";
import { authStorage } from "./authStorage";

export const ZAIKO_AUTH_STORAGE_KEY = "zaiko-kingaku-supabase-auth-token";

function normalizeSupabaseProjectUrl(input: string | undefined): string {
  const trimmed = (input ?? "").trim().replace(/^['"]|['"]$/g, "").replace(/\/+$/, "");
  if (!trimmed) return "";
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    return url.origin;
  } catch {
    return "";
  }
}

export const supabaseUrl = normalizeSupabaseProjectUrl(process.env.NEXT_PUBLIC_SUPABASE_URL);
const supabaseAnonKey = (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? "").trim().replace(/^['"]|['"]$/g, "");

export const supabase =
  supabaseUrl && supabaseAnonKey
    ? createClient(supabaseUrl, supabaseAnonKey, {
        auth: {
          storageKey: ZAIKO_AUTH_STORAGE_KEY,
          // localStorage の容量切れ（exceeded the quota）を避けるため IndexedDB に置く
          storage: authStorage,
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: false,
        },
      })
    : null;

export function getSupabaseConfigError(): string | null {
  if (supabase) return null;
  return "NEXT_PUBLIC_SUPABASE_URL と NEXT_PUBLIC_SUPABASE_ANON_KEY を設定してからビルドしてください。";
}

/** キー入力だけで入るための専用ユーザーのメールアドレス（秘密ではない）。パスワードがキー */
export const LOGIN_EMAIL = String(process.env.NEXT_PUBLIC_ZAIKO_LOGIN_EMAIL ?? "").trim();
export const NE_SYNC_WORKER_URL = String(process.env.NEXT_PUBLIC_NE_SYNC_WORKER_URL ?? "").trim().replace(/\/+$/, "");

/** GitHub Pages のサブパス（next.config.mjs の basePath と同じ） */
export const BASE_PATH = process.env.NODE_ENV === "production" ? "/zaikokingaku-keisan-kun" : "";
export const assetPath = (path: string) => `${BASE_PATH}${path}`;
