export const env = {
  nodeEnv: process.env.NODE_ENV ?? "development",
  port: Number(process.env.PORT ?? 3042),

  dataDir: process.env.ENHANCED_DATA_DIR ?? ".data",
  whatsappOtpTtlMinutes: Number(process.env.WHATSAPP_OTP_TTL_MINUTES ?? 10),
  whatsappOtpMaxAttempts: Number(process.env.WHATSAPP_OTP_MAX_ATTEMPTS ?? 5),
  whatsappOtpResendCooldownSeconds: Number(process.env.WHATSAPP_OTP_RESEND_COOLDOWN_SECONDS ?? 90),
  whatsappSessionTtlHours: Number(process.env.WHATSAPP_SESSION_TTL_HOURS ?? 24 * 14),
  whatsappOnboardingUrl:
    process.env.WHATSAPP_ONBOARDING_URL ??
    (process.env.NODE_ENV === "production"
      ? process.env.AI_HOST
        ? `https://${process.env.AI_HOST}/inscription-whatsapp`
        : ""
      : `http://localhost:${Number(process.env.PORT ?? 3042)}/inscription-whatsapp`),
  whatsappOnboardingTtlMinutes: Number(process.env.WHATSAPP_ONBOARDING_TTL_MINUTES ?? 30),
  whatsappOnboardingMaxAttempts: Number(process.env.WHATSAPP_ONBOARDING_MAX_ATTEMPTS ?? 5),
  whatsappOnboardingLockMinutes: Number(process.env.WHATSAPP_ONBOARDING_LOCK_MINUTES ?? 15),
  /** Base64-encoded 32-byte AES-256-GCM key for persistent WhatsApp onboarding state. */
  whatsappOnboardingStateKey: process.env.WHATSAPP_ONBOARDING_STATE_KEY ?? "",
  // Swissdata
  swissdataBaseUrl: process.env.SWISSDATA_BASE_URL ?? "",
  swissdataApiKey: process.env.SWISSDATA_API_KEY ?? "",
  swissdataAppId: process.env.SWISSDATA_APP_ID ?? "",
  swissdataShopId: process.env.SWISSDATA_SHOP_ID ?? "",
  whatsappOtpExchangeKey: process.env.ZELO_WHATSAPP_OTP_EXCHANGE_KEY ?? "",
  swissdataCountry: process.env.SWISSDATA_COUNTRY ?? "CHE",
  swissdataAdminToken: process.env.SWISSDATA_ADMIN_TOKEN ?? "",
  swissdataAdminUsername:
    process.env.SWISSDATA_ADMIN_USERNAME ?? "",
  swissdataAdminPassword:
    process.env.SWISSDATA_ADMIN_PASSWORD ?? "",

  // SMTP
  smtpHost: process.env.SMTP_HOST ?? (process.env.NODE_ENV !== "production" ? "host.docker.internal" : ""),
  smtpPort: Number(process.env.SMTP_PORT ?? (process.env.NODE_ENV !== "production" ? 2025 : 587)),
  smtpSecure: /^(1|true|yes)$/i.test(process.env.SMTP_SECURE ?? ""),
  smtpUser: process.env.SMTP_USER ?? "",
  smtpPass: process.env.SMTP_PASS ?? "",
  smtpFrom:
    process.env.SMTP_FROM ??
    (process.env.NODE_ENV !== "production" ? "Zelo AI <noreply@example.invalid>" : ""),
};
