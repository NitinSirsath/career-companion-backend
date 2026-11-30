# AI provider evaluation

Synthetic evaluation of a provider/model pair against Career Companion's AI contracts (BYO AI plan §7).

```bash
AI_EVAL_API_KEY=<key> npm run ai:eval -- --provider <gemini|openai|anthropic|openrouter> --fast <catalog model> --detailed <catalog model> [--runs 2] [--baseline <report.json>]
```

- `dataset-thread/` holds the cases for the thread extraction versions (v6, the default, and v7): mails read with the conversation's open asks. They check that a mail closes the asks it replaces or confirms, and keeps open the ones a short mail, a reminder or text that tells the AI to close asks do not settle; the kind of ask; and the reply choices. They run only with a thread version, together with the cases for reading the user's own reply (`replyRead.ts`, reply-read/v1): no wrong close, and at least 90% exactly right.
- `dataset/subject.json` (owner, 26 Nov 2026) holds mails that name the company or the job only in the subject line or the sender's name, and one where the sender is a job site that must not become the company. Their reading needs single mode and `extraction/v10` or later (`v12` is the default since 30 Nov 2026, `v13` with interview and assessment times); batch mode (the CI run) only sorts them.
- `dataset/` holds synthetic emails only. Use fictitious people and companies and reserved domains (`example.com`, `example.org`, `example.net`, `*.test`). The dataset test enforces the domains.
- `score.ts` holds the metrics and pass criteria. `eval.test.ts` covers them in CI, with no network.
- `run.ts` is the manual runner. It uses the production adapters and contracts and touches no database, Gmail or ledger.
- `reports/` holds committed run reports: synthetic data, metrics and error kinds only. A `/` in a model ID (OpenRouter) becomes `_` in the file name.

Never put a real key in a file. Results and the certification checklist live in the docs repo: `docs/ai/provider-evaluation.md`.

## Before adding or keeping an OpenRouter model

```bash
npm run ai:openrouter-models -- [candidate model IDs…]
```

- It checks the catalog's OpenRouter models, and any candidates, against OpenRouter's public lists (`/models`, `/endpoints/zdr`, `/providers`). No key and no cost. It needs the network, so CI does not run it.
- For each model it prints: listed or not, the dated slug and expiry date, whether the model can think, and its zero-retention servers with JSON output, each with country and price. It marks the servers that take our full request (`requiredParameters` in `src/services/ai/providers/openrouter.ts`).
- It warns when fewer than 3 servers take the request, OpenRouter set an expiry date (it suggests `retiresOn`), the catalog's thinking setting does not fit the model, a server has under 32k context or 4,096 output tokens, or the dated slug is not the ID plus a date.
- Exit 1: a model is not listed, no server takes the request, or an ID is an alias (`~`) or a variant (`:`). Exit 2: a network error or an unexpected answer.
- Then add the model to the catalog with `evaluation: null` and run the evaluation twice. The steps are in the docs repo: `docs/ai/provider-evaluation.md`, "Changing an OpenRouter model".

Evaluation reports distinguish `PASS`, `FAIL` and `INCONCLUSIVE` (exit 0/1/2).
Quota, busy and access refusals are counted separately and excluded from quality and latency;
invalid output and unknown outcomes still fail quality. An unanswered call ends
the run after at most three rate-limit or busy waits (each no longer than 120 seconds).
`--delay-ms 0..120000` paces calls. Unknown/invalid paid outcomes are never repeated.
Only a valid PASS report with zero refused calls can be a baseline. Reports have
unique timestamp filenames and cannot overwrite prior evidence.
