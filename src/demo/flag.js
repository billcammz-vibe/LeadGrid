// True only in a build made with VITE_DEMO_MODE=true (the public demo). Vite replaces the expression
// with a literal at build time, so a normal build contains none of the demo code.
export const DEMO = import.meta.env.VITE_DEMO_MODE === 'true';
