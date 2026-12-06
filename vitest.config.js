import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.js'],
    // Real per-file coverage of the logic under test. Pure-DOM view code (src/*.js renderers) is
    // deliberately not in scope — see the note in tests/README.md.
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/helpers.js', 'server/**/*.js'],
      exclude: ['server/placesSearch.js', 'server/geocode.js', 'server/siteAudit.js', 'server/assistant.js', 'server/generateEmail.js', 'server/summarizeReviews.js'],
    },
  },
});
