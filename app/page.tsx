import { ConverterWorkspace } from "@/components/ConverterWorkspace";
import { getSiteUrl } from "@/lib/site";

export default function Home() {
  const siteUrl = getSiteUrl();
  const structuredData = {
    "@context": "https://schema.org",
    "@type": "WebApplication",
    name: "Format Controller",
    url: siteUrl,
    applicationCategory: "UtilitiesApplication",
    operatingSystem: "Any",
    description:
      "Online file conversion and compression platform for images, PDF documents, Markdown, HTML, and text with temporary session storage and automatic cleanup.",
    featureList: [
      "Single and batch file conversion",
      "Image and PDF compression with Low, Balanced, High, and Custom presets",
      "In-browser file preview and before/after comparison",
      "Batch ZIP archive downloads",
      "Automatic temporary file deletion",
    ],
  };

  return (
    <main className="page-shell">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData) }}
      />
      <ConverterWorkspace />
    </main>
  );
}
