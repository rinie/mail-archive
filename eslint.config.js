const { configs, plugins } = require('eslint-config-airbnb-extended');

module.exports = [
  {
    ignores: [
      'node_modules/**', 'attachments/**', 'mail.duckdb*', 'archive/**', 'bulwark-lite/**',
      'drafts/**', 'secrets/**', 'locations*/**', 'partition_*/**',
      'frontend/src/.observablehq/**', 'frontend/dist/**',
    ],
  },
  plugins.importX,
  plugins.stylistic,
  plugins.node,
  ...configs.base.recommended,
  ...configs.node.recommended,
  {
    languageOptions: {
      sourceType: 'commonjs',
      parserOptions: { ecmaVersion: 'latest' },
    },
    rules: {
      'no-console': 'off',
    },
  },
  {
    // Ingestion is a synchronous, single-threaded CLI walk over local mbox
    // files (byte-exact offsets, no concurrent requests to serve) — sync
    // fs calls are the natural fit here, not an accidental blocking bug.
    files: ['backend/ingest/**/*.js', 'backend/fetch/**/*.js'],
    rules: {
      'n/no-sync': 'off',
    },
  },
  {
    // The JMAP spike server is local-only and single-user, and its reads are
    // small byte-range slices of the archive plus CSV files -- sync fs is
    // fine at this scale. Revisit (fs.promises) if it ever serves more than
    // one person.
    files: ['backend/jmap/**/*.js'],
    rules: {
      'n/no-sync': 'off',
    },
  },
  {
    // Observable Framework's config is an ES module.
    files: ['frontend/observablehq.config.js'],
    languageOptions: { sourceType: 'module' },
  },
];
