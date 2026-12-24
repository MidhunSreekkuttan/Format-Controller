import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Format Controller — Convert files simply",
  description: "Convert images between PNG, JPEG, and WebP. Your files are processed temporarily and never stored.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="en"><body>{children}</body></html>;
}
