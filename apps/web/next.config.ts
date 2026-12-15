import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // app-01 migration (案2): the web app ships as a self-contained
  // standalone server (apps/web/Dockerfile). Vercel builds ignore this
  // setting, so the current production path is unaffected.
  output: "standalone",
};

export default nextConfig;
