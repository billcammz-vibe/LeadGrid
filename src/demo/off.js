// Stand-in for ./client.js in every build that is NOT the public demo (see vite.config.js). It keeps the
// demo backend and its fixtures out of the real app's bundle entirely.
export const createDemoBackend = () => null;
