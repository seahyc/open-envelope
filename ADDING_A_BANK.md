# Adding a bank

The import pipeline is a fixed DAG. Bank-specific work lives in adapters, not in `pipeline-service.ts`.

## What you add

1. Create an adapter in `src/server/adapters/` (or `singapore/`) that implements `Adapter`:
   - `name` — stable id, e.g. `uob-card`
   - `supportedMimeTypes`
   - `canParse(content, filename, mimeType)` — score `0` if this is not your product. Use **header text**, not footers or filenames.
   - `parse(content)` — observations plus an optional `statementPeriod`
2. Register it in `AdapterRegistry.registerDefaults()` in `src/server/adapters/registry.ts`.
3. Add a synthetic `pdftotext -layout` fixture (leading spaces, no real customer data) and unit tests.

## What you do not edit

- Pipeline stage list or runner
- `/pipeline` graph layout code

`detect-format` fans out over `registry.getAll()`. A new adapter appears as a branch node on `/pipeline` automatically.

## Alerts vs statements

Alerts and statements are separate adapters (`uob-alert` and `uob-card`). Matching stays in the shared `match` stage.

## Checks

```bash
npm run typecheck
npx vitest run
```

## Senders without an adapter (drafted parsers)

Receipts and wallet mail (ride hailing, marketplaces, remittance) that no adapter parses land in the review queue as
`unparsed_alert`. OE can draft a parser for each such sender instead of a hand-written adapter:

- A parser is data, not code: per mail template, a subject regex and one regex per field (amount, currency, merchant,
  date, card last four). See `src/server/services/sender-parsers/spec.ts`.
- An LLM (`SENDER_PARSER_MODEL`: `codex`, the app's Codex sign-in, by default; or `claude`, the claude CLI
  in print mode with no tools) reads every queued mail of the sender on its own, then drafts the spec, and
  redrafts with the differences until the spec reproduces every read.
- OE activates a spec only if it agrees with the independent read of **every** queued sample (amount, currency,
  merchant, date, last four, direction). A card number is only ever its last four digits.
- Active specs run at ingest after the built-in patterns and before the LLM fallback and the review queue.
- A drafted parser's observation is a receipt: it joins the bank's alert or statement line for the same charge
  (same account and amount; within 30 minutes whatever the wording, or within a day when the receipt's brand is
  in the bank's merchant text) and never creates a transaction by itself.

```bash
node dist/scripts/sender-parsers.js draft          # draft, verify and activate, in place (needs the model signed in)
node dist/scripts/sender-parsers.js rerun --dry-run
node dist/scripts/sender-parsers.js rerun          # parsed mail becomes observations; the rest stays queued
node dist/scripts/sender-parsers.js status
```

To draft on another machine: `export-samples <file>` there, `draft-file <samples> <out>` where the model is signed in,
then `import <out>`, which verifies against the mail in the database before activating. The files hold mail text
and amounts: keep them owner-only and delete them afterwards.
