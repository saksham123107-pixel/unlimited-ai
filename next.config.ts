import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  /* config options here */
  typescript: {
    ignoreBuildErrors: true,
  },
  reactStrictMode: false,
  // Full-security pass: don't advertise the framework version.
  poweredByHeader: false,
};

export default nextConfig;
