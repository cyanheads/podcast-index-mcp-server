# podcast-index-mcp-server - Directory Structure

Generated on: 2027-01-01 03:25:51

```text
podcast-index-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   └── template.md
├── docs/
│   └── design.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── podcast-index-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── podcast-get-episodes.tool.ts
│   │       │   ├── podcast-get-related-shows.tool.ts
│   │       │   ├── podcast-get-shows.tool.ts
│   │       │   ├── podcast-get-transcript.tool.ts
│   │       │   ├── podcast-list-episodes.tool.ts
│   │       │   ├── podcast-list-reference.tool.ts
│   │       │   ├── podcast-search-shows.tool.ts
│   │       │   └── podcast-search-transcripts.tool.ts
│   │       ├── date-input.ts
│   │       ├── episode-input.ts
│   │       ├── episode-output.ts
│   │       ├── limits.ts
│   │       ├── show-input.ts
│   │       ├── show-output.ts
│   │       └── transcript-language.ts
│   ├── services/
│   │   ├── catalog/
│   │   │   ├── bun-sqlite.d.ts
│   │   │   ├── catalan-search.ts
│   │   │   ├── catalog-queries.ts
│   │   │   ├── catalog-service.ts
│   │   │   ├── catalog-worker.ts
│   │   │   ├── match-set.ts
│   │   │   ├── schema.ts
│   │   │   ├── show-record.ts
│   │   │   ├── show-reference.ts
│   │   │   ├── show-search.ts
│   │   │   ├── sqlite.ts
│   │   │   ├── store-files.ts
│   │   │   └── store-reader.ts
│   │   ├── feeds/
│   │   │   ├── apple-title.ts
│   │   │   ├── chapters.ts
│   │   │   ├── dates.ts
│   │   │   ├── decode.ts
│   │   │   ├── feed-episodes.ts
│   │   │   ├── feed-index.ts
│   │   │   ├── feed-operations.ts
│   │   │   ├── feed-parser.ts
│   │   │   ├── feed-service.ts
│   │   │   ├── feed-worker.ts
│   │   │   ├── passage-queries.ts
│   │   │   ├── publisher-files.ts
│   │   │   ├── request-slots.ts
│   │   │   ├── transcript-choice.ts
│   │   │   ├── transcript-parser.ts
│   │   │   ├── transcript-speakers.ts
│   │   │   └── types.ts
│   │   ├── text/
│   │   │   ├── catalan.ts
│   │   │   ├── html.ts
│   │   │   ├── http-url.ts
│   │   │   ├── language-names.ts
│   │   │   ├── normalize.ts
│   │   │   ├── notes-markdown.ts
│   │   │   ├── query-parser.ts
│   │   │   ├── spellings.ts
│   │   │   └── too-large-error.ts
│   │   ├── public-fetch.ts
│   │   ├── turns.ts
│   │   ├── unpack-body.ts
│   │   └── worker-client.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── fixtures/
│   │   ├── catalog-worker.ts
│   │   ├── feed-worker.ts
│   │   ├── held-thread.ts
│   │   ├── idle-client.ts
│   │   ├── lock-reader.ts
│   │   ├── markdown-tree.ts
│   │   ├── offline.ts
│   │   ├── run-build.ts
│   │   ├── scripted-worker.ts
│   │   ├── source.ts
│   │   └── sqlite-driver.ts
│   ├── fuzz/
│   │   ├── feed-parser.fuzz.test.ts
│   │   ├── feed-values.fuzz.test.ts
│   │   ├── notes-markdown.fuzz.test.ts
│   │   ├── podcast-search-shows.fuzz.test.ts
│   │   ├── query-parser.fuzz.test.ts
│   │   └── transcript-parser.fuzz.test.ts
│   ├── helpers/
│   │   ├── catalog-host.ts
│   │   ├── catalog-model.ts
│   │   ├── catalog-text.ts
│   │   ├── catalog-workers.ts
│   │   ├── compiled-server.ts
│   │   ├── deadlines.ts
│   │   ├── failures.ts
│   │   ├── fake-resolver.ts
│   │   ├── feed-index.ts
│   │   ├── feed-service.ts
│   │   ├── feed-timers.ts
│   │   ├── feed-workers.ts
│   │   ├── feeds.ts
│   │   ├── growth.ts
│   │   ├── held-workers.ts
│   │   ├── hostile-shows.ts
│   │   ├── live-tools.ts
│   │   ├── markdown-parser.ts
│   │   ├── markdown.ts
│   │   ├── offsets.ts
│   │   ├── open-catalog.ts
│   │   ├── output-schemas.ts
│   │   ├── publisher-host.ts
│   │   ├── retry-waits.ts
│   │   ├── search-cases.ts
│   │   ├── search-index.ts
│   │   ├── shown.ts
│   │   ├── small-store.ts
│   │   ├── source-catalog.ts
│   │   ├── temporary-directory.ts
│   │   └── tool-calls.ts
│   ├── integration/
│   │   ├── catalog-build.int.test.ts
│   │   ├── catalog-fields.int.test.ts
│   │   ├── catalog-page-sizes.int.test.ts
│   │   ├── catalog-service.int.test.ts
│   │   ├── feed-connections.int.test.ts
│   │   ├── feed-copies.int.test.ts
│   │   ├── feed-episodes.int.test.ts
│   │   ├── feed-failures.int.test.ts
│   │   ├── feed-limits.int.test.ts
│   │   ├── feed-safety.int.test.ts
│   │   ├── feed-turns.int.test.ts
│   │   ├── mirror-cli.int.test.ts
│   │   ├── podcast-feed-details.int.test.ts
│   │   ├── podcast-feed-pages.int.test.ts
│   │   ├── podcast-get-episodes.int.test.ts
│   │   ├── podcast-get-related-shows.int.test.ts
│   │   ├── podcast-get-shows.int.test.ts
│   │   ├── podcast-get-transcript.int.test.ts
│   │   ├── podcast-inputs.int.test.ts
│   │   ├── podcast-list-episodes.int.test.ts
│   │   ├── podcast-list-reference.int.test.ts
│   │   ├── podcast-search-shows.int.test.ts
│   │   ├── podcast-search-transcripts.int.test.ts
│   │   └── share-links.int.test.ts
│   ├── mcp-server/
│   │   └── tools/
│   │       ├── date-input.test.ts
│   │       ├── episode-output.test.ts
│   │       ├── limits.test.ts
│   │       └── show-input.test.ts
│   └── services/
│       ├── catalog/
│       │   ├── catalog-queries.pages.test.ts
│       │   ├── catalog-queries.test.ts
│       │   ├── schema.test.ts
│       │   ├── show-reference.test.ts
│       │   ├── sqlite.test.ts
│       │   └── store-files.test.ts
│       ├── feeds/
│       │   ├── chapters.test.ts
│       │   ├── dates.test.ts
│       │   ├── decode.test.ts
│       │   ├── feed-index.cache.test.ts
│       │   ├── feed-index.episodes.test.ts
│       │   ├── feed-index.excerpts.test.ts
│       │   ├── feed-index.faults.test.ts
│       │   ├── feed-index.transcripts.test.ts
│       │   ├── feed-parser.limits.test.ts
│       │   ├── feed-parser.test.ts
│       │   ├── request-slots.test.ts
│       │   ├── transcript-choice.test.ts
│       │   └── transcript-parser.test.ts
│       ├── text/
│       │   ├── control-characters.test.ts
│       │   ├── html.test.ts
│       │   ├── http-url.test.ts
│       │   ├── language-names.test.ts
│       │   ├── normalize.test.ts
│       │   ├── notes-markdown.test.ts
│       │   └── query-parser.test.ts
│       ├── public-fetch.packed.test.ts
│       ├── public-fetch.test.ts
│       ├── unpack-body.test.ts
│       └── worker-client.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
