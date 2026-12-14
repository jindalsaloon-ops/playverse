// PLAYVERSE web config.
//
// Only the Supabase project URL and the publishable (anon) key belong here.
// Like the Android APK, these are client-visible and safe: every table and RPC
// is still protected by Supabase Auth + RLS. Never put the service-role key,
// database password or any other secret in this file.
window.PLAYVERSE_CONFIG = {
  SUPABASE_URL: "https://vurbjqkgunkgudaermil.supabase.co",
  SUPABASE_PUBLISHABLE_KEY: "sb_publishable_Va7Xpv96Im87rymwfkmkug_aozthYQN",
  APP_VERSION: "web-1.0.0",
  // How often the app refreshes while open (milliseconds).
  POLL_MS: 10000
};
