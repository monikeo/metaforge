import type { NextConfig } from "next";

const isDevelopment = process.env.NODE_ENV === 'development';

/*
 * Images must never leave the device, except for the optional Gemini analysis. This policy makes the browser enforce that:
 * the page can only connect to its own origin and to the Gemini API, whatever code runs in it.
 *
 * Pages are static, so the inline scripts Next.js adds cannot carry a per-request nonce, and 'unsafe-inline' is needed for
 * them. React escapes everything the app shows; injected markup could still not send data anywhere else.
 */
const contentSecurityPolicy = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${isDevelopment ? " 'unsafe-eval'" : ''}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "font-src 'self'",
  `connect-src 'self' blob: https://generativelanguage.googleapis.com${isDevelopment ? ' ws:' : ''}`,
  "worker-src 'self'",
  "media-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'"
].join('; ');

const nextConfig: NextConfig = {
  devIndicators: false,
  poweredByHeader: false,
  turbopack: { root: process.cwd() },
  outputFileTracingRoot: process.cwd(),
  async headers() {
    return [{ source: '/:path*', headers: [
      { key: 'Content-Security-Policy', value: contentSecurityPolicy },
      { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
      { key: 'Cross-Origin-Resource-Policy', value: 'same-origin' },
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'Referrer-Policy', value: 'no-referrer' },
      { key: 'X-Frame-Options', value: 'DENY' },
      { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=()' },
    ] }];
  },
};

export default nextConfig;
