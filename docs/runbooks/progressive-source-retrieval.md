---
title: "Progressive source retrieval canary"
type: runbook
status: canary-only
---

# Progressive source retrieval canary

This canary reads currently published source files on demand. It builds a bounded document navigation set, reads ranges that match the question, and returns source-range evidence with `embeddingExecuted:false`. It does not create a vector query or change the existing Ask/search route. Conversation history is bounded per request. The server-owned CAS state model is prepared for the next persistent phase and is not exposed as client-provided authority in this canary.

## Enablement

All three environment values are required.

```text
RAG_ACCESS_MODE=oidc
RAG_UNIFIED_PUBLICATION_MODE=active
RAG_PROGRESSIVE_SOURCE_PROFILE=progressive-source/v1
```

The active knowledge configuration must resolve successfully. A missing profile returns `SOURCE_PROFILE_UNAVAILABLE` and does not fall back to indexed retrieval.

## Request

```json
{
  "question": "报销政策适用于哪些员工？",
  "history": [{"role": "user", "content": "我在查看今年的制度。"}],
  "expectedDiscoveryEpoch": "sha256:...",
  "budget": {"maxDocuments": 3, "maxSpans": 6}
}
```

Send the request to `POST /api/knowledge-bases/{corpusId}/progressive-source`. The endpoint derives tenant, actor and trust scope from the authenticated request. It never accepts a backend, database client, source URL or file path from the body.

## Response semantics

`navigation` contains bounded cards with document identity and short keywords. `evidence` contains source ranges with `documentVersion`, `sourceTextHash`, parser revision, UTF-16 offsets and a content hash. `sourceReferences` maps answer citation numbers to those ranges.

`diagnostics.navigationTruncated` records whether the navigation card or token budget cut the candidate set. `diagnostics.stopReason` reports `budget` when navigation or source reading reached a configured bound, `no_gain` when the selected sources produced no ranges, and `sufficient` when the read completed before a bound.

The canary fails closed when publication metadata has no byte size. It also checks returned source bytes before parsing, so an authority response cannot expand parser input beyond the 2 MiB canary limit.

`SOURCE_EPOCH_CHANGED` means the signed publication view changed before the request could be trusted. Retry discovery. A revoked or replaced source cannot be served from a previous result. `diagnostics.embeddingExecuted` is always false for this route.

## Upstream adaptation

The Anthropic quickstart uses full batch extraction, a resolver for open questions, analyzers that reread batches, and a global organizer. This canary uses the provenance and conflict principles while making extraction question-driven. The source file remains the authority. The upstream wiki-only miss behavior is represented as an explicit coverage result and the source reader is the only answer authority.

The quickstart's memory-store page limit and observed dangling links, duplicate aliases and oversized pages are treated as navigation and derived-artifact test cases for a future persistent source layer. They are not hidden by truncating a source evidence range.

## Validation

```powershell
node --test src/lib/source-retrieval/contracts.test.mjs src/lib/source-retrieval/navigation-compaction.test.mjs src/lib/source-retrieval/exploration-state.test.mjs
node --test src/lib/source-retrieval/source-reader.test.mjs src/lib/source-retrieval/progressive-runtime.test.mjs
pnpm exec tsc --noEmit --incremental false
```

The route needs an active OIDC publication database and a current publication view for an HTTP canary. Docker, PostgreSQL, Elasticsearch and Milvus were unavailable during the initial implementation check, so that live path remains unverified until an isolated stack is available.

## Rollback

Remove `RAG_PROGRESSIVE_SOURCE_PROFILE`. Existing indexed publication retrieval remains the only active path. Do not delete source assets or lifecycle records as part of a canary rollback.
