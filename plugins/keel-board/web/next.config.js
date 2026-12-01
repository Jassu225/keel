/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Briefing, the Daily log and Notes became one page, Desk. Query strings
  // (?project=) pass through to the destination.
  redirects() {
    return ['briefing', 'daily', 'notes'].flatMap((p) => [
      { source: `/${p}`, destination: '/desk', permanent: false },
      { source: `/${p}/:path*`, destination: '/desk', permanent: false },
    ]);
  },
};
module.exports = nextConfig;
