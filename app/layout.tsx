import type { Metadata, Viewport } from "next";
import { DM_Mono, DM_Sans, Space_Grotesk } from "next/font/google";
import { getSiteUrl } from "@/lib/site";
import "./globals.css";

const spaceGrotesk = Space_Grotesk({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-display",
  display: "swap",
});

const dmSans = DM_Sans({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-sans",
  display: "swap",
});

const dmMono = DM_Mono({
  subsets: ["latin"],
  weight: ["400", "500"],
  variable: "--font-mono",
  display: "swap",
});

const siteUrl = getSiteUrl();

export const viewport: Viewport = {
  themeColor: "#fbfaf5",
  width: "device-width",
  initialScale: 1,
};

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl),
  title: {
    default: "Format Controller — Convert & Compress Files Simply",
    template: "%s · Format Controller",
  },
  description:
    "Convert and compress images, PDFs, Markdown, text, and HTML in single or batch workflows. Files are processed in temporary encrypted storage and auto-deleted.",
  keywords: [
    "file converter",
    "image compression",
    "pdf compressor",
    "pdf to png",
    "markdown to pdf",
    "batch file conversion",
    "webp converter",
  ],
  alternates: {
    canonical: "/",
  },
  openGraph: {
    type: "website",
    url: siteUrl,
    siteName: "Format Controller",
    title: "Format Controller — Convert & Compress Files Simply",
    description:
      "Convert and compress images, PDFs, Markdown, text, and HTML with live previews and batch ZIP downloads. Files aren’t permanently kept.",
  },
  twitter: {
    card: "summary",
    title: "Format Controller — Convert & Compress Files Simply",
    description:
      "Convert and compress images, PDFs, Markdown, text, and HTML simply. Temporary files are automatically purged.",
  },
  robots: {
    index: true,
    follow: true,
  },
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html
      lang="en"
      className={`${spaceGrotesk.variable} ${dmSans.variable} ${dmMono.variable}`}
    >
      <body>{children}</body>
    </html>
  );
}
