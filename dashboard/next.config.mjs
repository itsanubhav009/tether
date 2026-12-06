/** @type {import('next').NextConfig} */
const nextConfig = {
  // The run-state reducer lives in ../src/events.ts and is imported, not copied:
  // the dashboard replays a run with exactly the function the workers use.
  experimental: { externalDir: true },
  serverExternalPackages: ["pg"],
  output: "standalone",
};
export default nextConfig;
