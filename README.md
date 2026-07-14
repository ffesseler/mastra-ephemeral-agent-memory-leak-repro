# Mastra ephemeral Agent memory leak reproduction

Minimal reproduction for a lifecycle leak in `@mastra/core@1.50.1`.

Calling `stream()` on a short-lived standalone `Agent` creates an ephemeral
`Mastra`. The ephemeral instance registers an `onScorerRun` handler on Mastra's
module-level hook emitter, but it is never torn down when the Agent is discarded.
The handler retains the ephemeral Mastra and produces linear heap growth when a
server creates one Agent per request.

No API key or external service is required. The Anthropic streaming response is
mocked locally.

This is a remaining standalone-Agent case related to
[mastra-ai/mastra#18762](https://github.com/mastra-ai/mastra/issues/18762) and
its fix in
[mastra-ai/mastra#18763](https://github.com/mastra-ai/mastra/pull/18763).
Version 1.50.1 unregisters an ephemeral Mastra's hook when `__registerMastra()`
is subsequently called, but a discarded standalone Agent never reaches that
cleanup path.

## Environment

- Node.js 22
- npm
- `@mastra/core@1.50.1`
- `@ai-sdk/anthropic@4.0.2`

## Install

```bash
npm install
```

## Reproduce

```bash
npm run repro
```

The script creates 100 standalone Agents and fully consumes one mocked stream
from each. After the initial warm-up, forced-GC heap usage continues growing
linearly:

```text
mode=standalone iterations=100
baseline           heap=61.2 MB rss=159.9 MB
after 20           heap=73.8 MB rss=194.3 MB
after 40           heap=76.4 MB rss=201.2 MB
after 60           heap=79.2 MB rss=205.0 MB
after 80           heap=81.9 MB rss=209.5 MB
after 100          heap=84.7 MB rss=212.1 MB
final              heap=84.7 MB rss=212.1 MB
```

Change the number of iterations with `N`:

```bash
N=20 npm run repro
```

## Control: shared Mastra

Register every Agent on one shared Mastra before streaming:

```bash
npm run control
```

The heap stabilizes after warm-up:

```text
mode=shared iterations=100
baseline           heap=61.2 MB rss=162.5 MB
after 20           heap=70.8 MB rss=189.4 MB
after 40           heap=70.6 MB rss=194.1 MB
after 60           heap=70.7 MB rss=196.0 MB
after 80           heap=70.8 MB rss=196.7 MB
after 100          heap=70.8 MB rss=197.0 MB
final              heap=70.8 MB rss=197.0 MB
```

## Control: trigger the existing late cleanup

Let each Agent create its ephemeral Mastra, then call `__registerMastra()` after
the stream. This reaches the existing cleanup branch, including
`ephemeralMastra.__unregisterHooks()`:

```bash
npm run late-cleanup
```

This control isolates the missing standalone-Agent teardown from the shared
Mastra workaround.

Both controls use `Agent.__registerMastra()`, which is an internal API. They are
included to demonstrate the lifecycle issue, not as a recommended public API.

## Expected behavior

After a standalone Agent finishes streaming and is no longer referenced, its
internally owned ephemeral Mastra should be releasable. Repeated short-lived
Agent usage should not cause linear heap growth.

## Actual behavior

The module-level scorer hook emitter retains a handler created by each ephemeral
Mastra. The ephemeral Mastra remains reachable after the Agent is discarded,
and heap usage grows with every stream.

## Note about the scheduler interval

`@mastra/core@1.47.0` also left one 10-second scheduler interval behind per
standalone Agent. That specific timer accumulation no longer reproduces in
1.50.1 because idle ephemeral Mastras no longer start the scheduler. The memory
leak demonstrated here remains present through the scorer hook lifecycle.
