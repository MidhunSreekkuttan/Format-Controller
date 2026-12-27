import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  async rewrites() {
    const apiUrl = process.env.FASTAPI_URL ?? "http://127.0.0.1:8001";
    return {
      beforeFiles: [],
      afterFiles: [{ source: "/api/:path*", destination: `${apiUrl}/api/:path*` }],
      fallback: [],
    };
  },
};

export default nextConfig;
