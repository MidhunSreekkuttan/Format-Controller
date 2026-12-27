export function getSiteUrl(): string {
  const explicit = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  if (explicit) return explicit.replace(/\/$/, "");
  const prodHost = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  if (prodHost) return `https://${prodHost}`;
  const previewHost = process.env.VERCEL_URL?.trim();
  if (previewHost) return `https://${previewHost}`;
  return "http://localhost:3000";
}
