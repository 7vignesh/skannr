# Benchmarks

Measured results for `skannr benchmark`, with the exact repositories, commits, queries and machine, so you can rerun them.

Raw data: [`benchmarks/results.json`](./benchmarks/results.json). Scenario files: [`benchmarks/`](./benchmarks).

## What is measured

For each scenario skannr is asked one question about one directory of a repository, and returns its top 10 files as skeletons. The benchmark then compares:

- **Reduction vs module:** the tokens in the skeletons it returned, against the tokens in every `.ts`/`.tsx` file in that directory. This is "what you would send if you pasted the whole module".
- **Reduction vs top files raw:** the skeleton tokens against the raw source of the same 10 files. This isolates what skeleton generation alone saves, without the benefit of ranking.
- **Keyword coverage:** how many of the query's words appear in the top-ranked file's path or skeleton (top-1), and on average across the top 5.
- **Path intent match:** the share of the top 5 files whose path contains a query word.

Tokens are counted by skannr's own approximate counter (it splits text on whitespace and punctuation), so they are not model tokens. Use the numbers to compare skeletons with source, not to estimate a bill. For directories over 200 files the module baseline is estimated from a 200-file sample and extrapolated.

Keyword coverage and path match measure whether the returned files mention the query's words. They do not measure whether the files answer the question.

## Results

Windows x64, Intel Core i5-1135G7 (8 threads), 16 GB RAM, Node v22.21.1. skannr at `eddbfc8` plus the `--scenarios` option. Times are cold-cache runs.

| Repo (commit) | Directory | Query | Files | Module tokens | Top 10 raw | Skeletons | vs module | vs top 10 raw | Top-1 coverage | Time |
|---|---|---|---|---|---|---|---|---|---|---|
| nestjs/nest (`fed38a7`) | `packages/core` | dependency injection and module resolution | 318 | 103,867* | 24,370 | 7,643 | 92.6% | 68.6% | 100% | 77.3 s |
| nestjs/nest | `packages/common` | exception handling and http errors | 294 | 74,876* | 10,615 | 6,770 | 91.0% | 36.2% | 60% | 71.6 s |
| typeorm/typeorm (`911177c`) | `packages/typeorm/src` | query builder and SQL generation | 496 | 527,129* | 61,358 | 17,991 | 96.6% | 70.7% | 80% | 63.8 s |
| typeorm/typeorm | `packages/typeorm/src/driver` | database connection management | 90 | 181,702 | 48,546 | 50,620 | 72.1% | -4.3% | 100% | 12.8 s |
| trpc/trpc (`8405090`) | `packages/server` | router procedure and middleware | 105 | 50,539 | 10,718 | 7,568 | 85.0% | 29.4% | 100% | 14.4 s |
| trpc/trpc | `packages/client` | http link batching | 52 | 21,263 | 5,281 | 2,343 | 89.0% | 55.6% | 67% | 7.3 s |

\* Extrapolated from a 200-file sample.

| | vs module | vs top 10 raw |
|---|---|---|
| Mean of 6 | **87.7%** | **42.7%** |
| Range | 72.1% to 96.6% | -4.3% to 70.7% |

Mean top-1 keyword coverage 84.5%, mean top-5 coverage 70.8%, mean path-intent match 73.3%.

## What these numbers say

- **Against pasting a whole module, the typical saving is about 88%** (72% to 97%). The 96.5% figure that earlier versions of the README and landing page gave as a headline is about the top of this range (96.6%), reached on one of six scenarios. It is not the typical result.
- **Skeleton generation alone saves less: 43% on average, and it can be negative.** In the TypeORM `driver` scenario the skeletons (50,620 tokens) are larger than the raw files (48,546). Skeletons keep every signature and type, and add a header and line comments, so for files that are mostly declarations they do not shrink. Most of the saving in the headline number comes from returning 10 files instead of the whole directory.
- **Cold queries are slow on large modules.** 52 to 105 files took 7 to 14 seconds; 294 to 496 files took 64 to 77 seconds. A warm rerun of the `packages/core` query took 104 ms. A `skannr risk` run with one file touched in the full NestJS repo (2,277 TypeScript files) took 19.9 to 23.6 seconds. On this repository (66 files) a cold query takes about 2 seconds (0.6 s warm) and `risk` about 1.4 seconds. Tracked in [#16](https://github.com/7vignesh/skannr/issues/16).

## Reproduce

`--scenarios` is not in the published 0.2.4 package yet, so build skannr from a checkout and run the benchmark with the repository being measured as the working directory:

```bash
git clone https://github.com/7vignesh/skannr.git && cd skannr && npm install && npm run build && cd ..

git clone https://github.com/trpc/trpc.git && cd trpc
git checkout 8405090580983cc54b9fe4b062f6fc39e4e9549c
node ../skannr/dist/benchmark.js --scenarios ../skannr/docs/benchmarks/trpc.json
```

The scenario file is a JSON array of `{ "moduleKey": "<directory under the repo root>", "query": "<question>", "limit": 10 }`. Results print to the terminal and are also written to `benchmark-results.json` in the skannr checkout (the file is gitignored). On large modules expect minutes, not seconds (see the Time column).

The repository's own benchmark test (`tests/benchmark.test.ts`) checks that scenario files load and that module paths resolve. It does not check the figures above.

## Limits

- One machine. Each scenario was run once, except the two TypeORM scenarios, which were run twice: every token count matched, and the times differed by 0.8% and 3.9%.
- Six scenarios across three TypeScript repositories. No Python, Go, Rust or Java repositories were measured.
- The queries are mine, written before looking at results, and they are not a labelled relevance set. There is no measurement of whether the returned files contain the answer.
- A reduction in tokens is not a reduction in cost or an improvement in answers. The benchmark does not call a model.

## Tool-call comparison (zero-LLM, scripted)

`npm run bench:tools` replays two ways an agent can collect the code it needs for each of the 8 questions in [`benchmarks/queries.json`](../benchmarks/queries.json), the same question set as the accuracy evaluation below. It does not call a model.

- **Raw:** `Read` every file the question needs, in full.
- **Skannr:** `get_file_skeleton` for each of those files. For every answer line (an `evidence` quote in the question set) that the skeleton does not already contain, `read_symbol_range` on the smallest symbol whose line range covers it. If no symbol covers the line, a full `Read` of that file.

Tokens are counted with `o200k_base` (gpt-tokenizer 4.1.2) on the exact text each tool returns: the file for `Read`, and for the two skannr tools the JSON the MCP server sends (`JSON.stringify(payload, null, 2)`, including field names and line ranges). The last column checks, verbatim, that each route returned every answer line.

| Question | Files | Raw: calls | Raw: tokens | Skannr: calls | Skannr: tokens | Saved | Answer lines covered (raw / skannr) |
|---|---:|---:|---:|---:|---:|---:|---|
| entry-skeleton-call | 2 | 2 | 1,490 | 3 | 1,934 | -29.8% | 3/3 / 3/3 |
| entry-guard-command | 3 | 3 | 9,336 | 5 | 3,892 | 58.3% | 4/4 / 4/4 |
| interface-language-adapter | 1 | 1 | 220 | 1 | 499 | -126.8% | 6/6 / 6/6 |
| strip-function-body | 1 | 1 | 3,422 | 2 | 1,754 | 48.7% | 2/2 / 2/2 |
| strip-variable-initializer | 1 | 1 | 3,422 | 2 | 1,799 | 47.4% | 2/2 / 2/2 |
| edge-parse-failure | 1 | 1 | 143 | 2 | 379 | -165% | 2/2 / 2/2 |
| edge-unknown-extension | 1 | 1 | 525 | 3 | 829 | -57.9% | 2/2 / 2/2 |
| edge-blocking-finding | 1 | 1 | 1,436 | 2 | 872 | 39.3% | 2/2 / 2/2 |
| **All 8** | 11 | 11 | 19,994 | 20 | 11,958 | 40.2% | 23/23 / 23/23 |

In-process time for all 8 questions, median of 5 runs: raw 1.3 to 1.8 ms; skannr 2,449 to 2,652 ms cold (every skeleton rebuilt), 11.1 to 11.2 ms warm (served from `.skannr/cache`). Two runs; the token counts were identical, the times are the range.

Measured at skannr `c32cce7` plus this change, Windows x64, Intel Core i5-1135G7, 16 GB RAM, Node v22.21.1. Every call of every route is in [`benchmarks/results/tool-call-bench.json`](../benchmarks/results/tool-call-bench.json).

What these numbers say:

- **Skeleton-first saved 40% of tokens over the 8 questions, and cost more on half of them.** It wins on large files where the answer sits in one or two functions (`entry-guard-command`: 9,336 to 3,892). It loses on small files (143 to 1,436 tokens): the skeleton JSON plus one symbol slice is bigger than the whole file, because the JSON repeats the skeleton header, line ranges and field names. On a file that is mostly declarations (`interface-language-adapter`, 220 tokens) the skeleton alone is 499.
- **It takes more calls:** 20 against 11. Each extra call is a model round trip in a real agent, which this benchmark does not time.
- **This is an upper bound for skannr.** The script knows the answer lines and always opens the right symbol. A real agent can open the wrong symbol, or read the whole file anyway. The raw route is also simple: it does not use `offset`/`limit` reads or grep, which real agents do.
- **Warm calls are fast, cold calls are not.** Serving 20 calls from the cache took about 11 ms. Building the same skeletons cold took about 2.5 s, almost all of it in ts-morph. Node startup and MCP transport are excluded from both.
- Only TypeScript, one repository (this one), 8 questions.

Reproduce: `npm install && npm run bench:tools` (`-- --runs <n>` for more timed runs).

## Accuracy evaluation (pending)

`npm run bench:eval` asks a model each of the 8 questions twice, once with the full source of the files it needs and once with their skeletons, and scores both answers mechanically: an answer passes only if it names every required file, symbol and term. **It has not been run, because it needs an `OPENROUTER_API_KEY` or `OPENAI_API_KEY`. No accuracy results exist, and nothing on this page says anything about answer quality.**

The dry run needs no key and calls no model. It builds both prompts for every question and checks which cited answer lines survive in the skeleton:

```
npm run bench:eval -- --dry-run
```

| Question | Category | Raw prompt tokens | Skeleton prompt tokens | Source lines the answer cites that the skeleton keeps |
|---|---|---:|---:|---:|
| entry-skeleton-call | entry-point-trace | 1,642 | 626 | 1 of 3 |
| entry-guard-command | entry-point-trace | 9,504 | 1,621 | 2 of 4 |
| interface-language-adapter | exported-interface | 340 | 395 | 6 of 6 |
| strip-function-body | stripping-rule | 3,559 | 855 | 1 of 2 |
| strip-variable-initializer | stripping-rule | 3,559 | 855 | 1 of 2 |
| edge-parse-failure | edge-case | 265 | 206 | 0 of 2 |
| edge-unknown-extension | edge-case | 652 | 433 | 0 of 2 |
| edge-blocking-finding | edge-case | 1,562 | 589 | 1 of 2 |

The skeleton keeps 12 of the 23 cited lines verbatim, and for 2 questions it keeps none. A missing line does not mean the question cannot be answered from the skeleton, since signatures and placeholders remain. It marks where the answer depends on a function body, which is what the accuracy run will test.

Method, for when it is run: temperature 0, one request per question and context (16 requests), answers and scores written to `benchmarks/results/accuracy-eval.json`. The repository's absolute path is stripped from skeletons before anything is sent, and the run refuses to start if any prompt would still contain it.

## Token Diet Report

`skannr report --format md` or `--format html` measures a whole repository the same way as `bench:tokens`, file by file: each supported source file is compared with its own skeleton, and the results are totalled per directory. It also lists the most-imported files and every file whose skeleton is larger than its source. Test files are left out unless you pass `--include-tests`. `--redact` replaces the project name, directories and file paths with pseudonyms such as `dir-3` and `file-12.ts`, so the report can be shared. The HTML file is self-contained: inline CSS, no scripts, no external requests.

Counts are exact `o200k_base` when the optional `gpt-tokenizer` package is installed (it is a dev dependency of skannr, not a runtime one), otherwise approximate, and the report says which. On this repository with this change applied: 94 files, 143,573 to 38,608 tokens (73.1% saved, `o200k_base`), 6 files larger as skeletons. The number moves with the code, so regenerate it rather than quoting this one.
