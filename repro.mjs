if (typeof global.gc !== 'function') {
  throw new Error('Run this script with node --expose-gc');
}

const [{ Agent }, { Mastra }, { InMemoryStore }, { EventEmitterPubSub }, { createAnthropic }] =
  await Promise.all([
    import('@mastra/core/agent'),
    import('@mastra/core/mastra'),
    import('@mastra/core/storage'),
    import('@mastra/core/events'),
    import('@ai-sdk/anthropic'),
  ]);

const supportedModes = new Set(['standalone', 'shared', 'late-cleanup']);
const mode = process.env.MODE ?? 'standalone';
if (!supportedModes.has(mode)) {
  throw new Error(`Unsupported MODE=${mode}`);
}

const iterations = Number(process.env.N ?? 100);

function sse(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function fakeAnthropicResponse() {
  let body = '';
  body += sse('message_start', {
    type: 'message_start',
    message: {
      id: 'msg_repro',
      type: 'message',
      role: 'assistant',
      content: [],
      model: 'claude-sonnet-5',
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 30_000, output_tokens: 1 },
    },
  });
  body += sse('content_block_start', {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'text', text: '' },
  });

  const text = 'This is a deterministic mocked streaming response. '.repeat(10);
  for (let index = 0; index < 200; index += 1) {
    body += sse('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text },
    });
  }

  body += sse('content_block_stop', {
    type: 'content_block_stop',
    index: 0,
  });
  body += sse('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 25_000 },
  });
  body += sse('message_stop', { type: 'message_stop' });
  return body;
}

const fakeFetch = async () =>
  new Response(fakeAnthropicResponse(), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });

const lifecycleMastra =
  mode === 'standalone'
    ? undefined
    : new Mastra({
        logger: false,
        storage: new InMemoryStore(),
        pubsub: new EventEmitterPubSub(),
      });

if (lifecycleMastra) {
  await lifecycleMastra.startWorkers();
}

function megabytes(bytes) {
  return (bytes / 1024 / 1024).toFixed(1);
}

function report(label) {
  global.gc();
  const memory = process.memoryUsage();
  console.log(
    `${label.padEnd(18)} heap=${megabytes(memory.heapUsed)} MB` +
      ` rss=${megabytes(memory.rss)} MB`,
  );
}

async function runStream(iteration) {
  const provider = createAnthropic({
    apiKey: 'unused-fake-key',
    fetch: fakeFetch,
  });

  const agent = new Agent({
    id: `disposable-agent-${iteration}`,
    name: `Disposable Agent ${iteration}`,
    instructions: `Unique instruction ${iteration}. `.repeat(5_000),
    model: provider('claude-sonnet-5'),
  });

  if (mode === 'shared') {
    // Prevent creation of an ephemeral Mastra in the control case.
    agent.__registerMastra(lifecycleMastra);
  }

  const stream = await agent.stream(
    [{ role: 'user', content: `Request ${iteration}` }],
    {
      maxSteps: 5,
      modelSettings: { maxOutputTokens: 64_000 },
      toolChoice: 'auto',
    },
  );

  for await (const _part of stream.fullStream) {
    // Fully consume the stream, matching a real server request lifecycle.
  }

  try {
    await stream.totalUsage;
  } catch {
    // Usage is not relevant to this lifecycle reproduction.
  }

  if (mode === 'late-cleanup') {
    // This reaches Agent.__registerMastra's cleanup branch after the ephemeral
    // Mastra has been created. It unregisters the ephemeral scorer hook.
    agent.__registerMastra(lifecycleMastra);
  }
}

console.log(`mode=${mode} iterations=${iterations}`);
report('baseline');

for (let iteration = 1; iteration <= iterations; iteration += 1) {
  await runStream(iteration);
  if (iteration % 20 === 0) {
    report(`after ${iteration}`);
  }
}

report('final');

if (lifecycleMastra) {
  await lifecycleMastra.shutdown();
}

process.exit(0);
