export type WorkspaceMode = "convert" | "compress" | "history";
export type CompressionPreset = "low" | "balanced" | "high" | "custom";

export interface FormatOption {
  value: string;
  label: string;
}

export interface CapabilitiesInfo {
  limits: {
    directMaxUploadBytes: number;
    directMaxOutputBytes: number;
    blobMaxUploadBytes: number;
    blobMaxOutputBytes: number;
    maxImagePixels: number;
    maxPdfImagePages: number;
  };
  serverlessEngines: {
    image: boolean;
    pdf: boolean;
    document: boolean;
  };
  mediaEngine: {
    available: boolean;
    mode: string;
    videoFormats: string[];
    audioFormats: string[];
    previewOnlyFormats: string[];
  };
  compressionSupported: string[];
  compressionPresets: CompressionPreset[];
}

export interface SessionInfo {
  storageMode: "vercel-token" | "vercel-presigned" | "local-dev" | "unconfigured";
  blobAccess: "public" | "private";
  sessionPrefix: string;
  maxUploadBytes: number;
  maxBatchFiles: number;
  tempTtlSeconds: number;
  capabilities: CapabilitiesInfo | null;
}

export interface FileDetails {
  width?: number;
  height?: number;
  mode?: string;
  hasAlpha?: boolean;
  hasExif?: boolean;
  pageCount?: number;
  pageWidth?: number;
  pageHeight?: number;
  lineCount?: number;
  charCount?: number;
  previewText?: string;
  durationSeconds?: number;
  note?: string;
  [key: string]: unknown;
}

export interface ConversionSettings {
  // Image settings
  quality: number;
  width: string;
  height: string;
  maintainAspect: boolean;
  resizeMode: "fit" | "fill" | "exact";
  stripMetadata: boolean;
  // PDF to image/text settings
  pageRange: string;
  dpi: number;
  // Document to PDF settings
  pageSize: "a4" | "letter";
  orientation: "portrait" | "landscape";
  margin: "compact" | "normal" | "wide";
  // Compression custom settings
  preset: CompressionPreset;
  maxDimension: string;
  dpiThreshold: number;
  dpiTarget: number;
  imageQuality: number;
  downsampleImages: boolean;
  // Media worker settings (only shown when media worker is active)
  videoResolution: string;
  videoFps: string;
  keepAudio: boolean;
  audioBitrate: string;
  audioSampleRate: string;
}

export const DEFAULT_SETTINGS: ConversionSettings = {
  quality: 88,
  width: "",
  height: "",
  maintainAspect: true,
  resizeMode: "fit",
  stripMetadata: false,
  pageRange: "all",
  dpi: 144,
  pageSize: "a4",
  orientation: "portrait",
  margin: "normal",
  preset: "balanced",
  maxDimension: "",
  dpiThreshold: 180,
  dpiTarget: 144,
  imageQuality: 78,
  downsampleImages: true,
  videoResolution: "original",
  videoFps: "original",
  keepAudio: true,
  audioBitrate: "192k",
  audioSampleRate: "44100",
};

export type QueueItemStatus =
  | "uploading"
  | "validating"
  | "ready"
  | "processing"
  | "completed"
  | "error"
  | "preview-only";

export interface ProcessedResult {
  downloadFilename: string;
  sourceFormat: string;
  outputFormat: string;
  contentType: string;
  originalSize: number;
  outputSize: number;
  savedBytes: number;
  savedPercent: number;
  fileToken: string;
  expiresAt: number;
  details: FileDetails;
  downloaded?: boolean;
}

export interface QueueItem {
  id: string;
  file: File;
  localPreviewUrl: string;
  filename: string;
  sizeBytes: number;
  status: QueueItemStatus;
  stageLabel: string;
  uploadProgress: number;
  error?: string;
  sourcePathname?: string;
  sourceToken?: string;
  detectedFormat?: string;
  sourceLabel?: string;
  category?: "image" | "pdf" | "document" | "video" | "audio" | "unknown";
  mimeType?: string;
  details: FileDetails;
  convertOutputs: FormatOption[];
  compressOutputs: FormatOption[];
  targetFormat: string;
  settings: ConversionSettings;
  result?: ProcessedResult;
}

export interface HistoryEntry {
  id: string;
  originalFilename: string;
  downloadFilename: string;
  sourceFormat: string;
  outputFormat: string;
  mode: "convert" | "compress";
  status: "ready" | "downloaded" | "expired" | "failed";
  createdAt: number;
  expiresAt?: number;
  originalSize: number;
  outputSize?: number;
  savedPercent?: number;
  fileToken?: string;
  errorMessage?: string;
}
