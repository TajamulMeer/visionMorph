import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  output:         'standalone',
  reactStrictMode: true,

  experimental: {
    typedRoutes: true,
  },

  images: {
    remotePatterns: [
      { protocol: 'https', hostname: 'cdn.visionmorph.ai' },
      { protocol: 'https', hostname: 'firebasestorage.googleapis.com' },
      { protocol: 'https', hostname: 'lh3.googleusercontent.com' },
    ],
  },

  async headers() {
    return [
      {
        source:  '/(.*)',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
        ],
      },
    ];
  },
};

export default nextConfig;
