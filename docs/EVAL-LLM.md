# AI planner end-to-end test: the same 30 held-out cases (Qwen 3)

Each case is typed to the AI planner (Qwen 3) in words, as a judge would. The model must choose the tool, pass the right numbers to `evaluate_case`, read the result and state a final decision. Scoring is the same as [`EVAL.md`](EVAL.md).

Run with `SOLARMIND_TOKEN=... npx tsx scripts/llm-eval.ts https://<server>`. Qwen 3's free daily allowance on Cloudflare limits how many cases fit in one day; the script stops when it runs out and reports the cases that ran.

The Qwen 3 run is scheduled for 14 December, when the daily allowance resets; this file will hold its table.
