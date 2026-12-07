const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  getDateTimeContext,
  getSubAgentDocsCandidatePaths,
  isPromptTemplateError,
  measureContextWindow,
  chooseContextInjectionStrategy,
  promptPreprocessor,
} = require("../dist/promptPreprocessor.js");

test("getDateTimeContext includes unambiguous UTC and local time", () => {
  const context = getDateTimeContext(new Date("2026-08-30T10:15:30.000Z"), "Europe/Berlin");

  assert.match(context, /UTC: 2026-08-30T10:15:30\.000Z/);
  assert.match(context, /Local \(Europe\/Berlin\)/);
  assert.match(context, /12:15:30/);
});

test("getSubAgentDocsCandidatePaths prefers plugin path then workspace fallback", () => {
  const workspace = path.resolve("/tmp/workspace");
  const candidates = getSubAgentDocsCandidatePaths(workspace);

  // Returns 4 paths: plugin root, plugin instructions/, workspace instructions/, workspace root
  assert.equal(candidates.length, 4);
  
  // Plugin paths come first (root and instructions/)
  assert.ok(candidates[0].endsWith("subagent_docs.md"));
  assert.ok(candidates[1].includes("instructions") && candidates[1].endsWith("subagent_docs.md"));
  
  // Workspace fallbacks come last (instructions/ then root)
  assert.ok(candidates[2].includes(workspace) || candidates[2].includes("\\tmp\\workspace") || candidates[2].includes("/tmp/workspace"));
  assert.ok(candidates[3].includes(workspace) || candidates[3].includes("\\tmp\\workspace") || candidates[3].includes("/tmp/workspace"));
});

test("measureContextWindow skips applyPromptTemplate on empty chat history", async () => {
  let applyCalled = false;
  const emptyCtx = {
    getLength: () => 0,
    getMessagesArray: () => [],
  };
  const mockModel = {
    getContextLength: async () => 8192,
    applyPromptTemplate: async () => {
      applyCalled = true;
      throw new Error("Jinja Exception: No user query found in messages.");
    },
    countTokens: async () => 0,
  };

  const result = await measureContextWindow(emptyCtx, mockModel);
  assert.equal(applyCalled, false);
  assert.deepEqual(result, {
    totalTokensInContext: 0,
    modelContextLength: 8192,
    modelRemainingContextLength: 8192,
    contextOccupiedPercent: 0,
  });
});

test("measureContextWindow falls back to message token sum when applyPromptTemplate throws", async () => {
  const ctx = {
    getLength: () => 2,
    getMessagesArray: () => [
      { getText: () => "system prompt" },
      { getText: () => "" },
    ],
  };
  const mockModel = {
    getContextLength: async () => 4096,
    applyPromptTemplate: async () => {
      throw new Error("Jinja Exception: No user query found in messages.");
    },
    countTokens: async (text) => text.length,
  };

  const result = await measureContextWindow(ctx, mockModel);
  assert.equal(result.totalTokensInContext, 13);
  assert.equal(result.modelContextLength, 4096);
  assert.equal(result.modelRemainingContextLength, 4083);
  assert.ok(Math.abs(result.contextOccupiedPercent - (13 / 4096) * 100) < 1e-9);
});

test("measureContextWindow uses applyPromptTemplate when it succeeds", async () => {
  const ctx = {
    getLength: () => 1,
    getMessagesArray: () => [{ getText: () => "hello" }],
  };
  const mockModel = {
    getContextLength: async () => 1000,
    applyPromptTemplate: async () => "<|user|>hello<|end|>",
    countTokens: async (text) => text.length,
  };

  const result = await measureContextWindow(ctx, mockModel);
  assert.equal(result.totalTokensInContext, 20);
  assert.equal(result.modelRemainingContextLength, 980);
  assert.equal(result.contextOccupiedPercent, 2);
});

test("measureContextWindow rethrows non-template errors such as model unloaded or AbortError", async () => {
  const ctx = {
    getLength: () => 1,
    getMessagesArray: () => [{ getText: () => "hello" }],
  };

  const unloadedModel = {
    getContextLength: async () => 4096,
    applyPromptTemplate: async () => {
      throw new Error("generic.specificModelUnloaded: Model has been unloaded");
    },
    countTokens: async () => 5,
  };
  await assert.rejects(() => measureContextWindow(ctx, unloadedModel), /specificModelUnloaded/);

  const abortErr = new Error("Aborted");
  abortErr.name = "AbortError";
  const abortedModel = {
    getContextLength: async () => 4096,
    applyPromptTemplate: async () => {
      throw abortErr;
    },
    countTokens: async () => 5,
  };
  await assert.rejects(() => measureContextWindow(ctx, abortedModel), (err) => err.name === "AbortError");
  assert.equal(isPromptTemplateError(abortErr), false);
});

test("measureContextWindow fallback includes toolCallRequests and toolCallResults tokens", async () => {
  const toolReq = { type: "function", name: "read_file", arguments: { path: "a.txt" } };
  const toolRes = { content: "file-body-content", toolCallId: "call_1" };
  const ctx = {
    getLength: () => 2,
    getMessagesArray: () => [
      {
        getText: () => "",
        getToolCallRequests: () => [toolReq],
        getToolCallResults: () => [],
      },
      {
        getText: () => "",
        getToolCallRequests: () => [],
        getToolCallResults: () => [toolRes],
      },
    ],
  };
  const mockModel = {
    getContextLength: async () => 4096,
    applyPromptTemplate: async () => {
      throw new Error("Jinja Exception: No user query found in messages.");
    },
    countTokens: async (text) => text.length,
  };

  const result = await measureContextWindow(ctx, mockModel);
  const expected = JSON.stringify(toolReq).length + toolRes.content.length;
  assert.equal(result.totalTokensInContext, expected);
  assert.equal(result.modelRemainingContextLength, 4096 - expected);
});

test("measureContextWindow clamps remaining context at 0 and occupied percent at 100 on overflow or zero context", async () => {
  const ctx = {
    getLength: () => 1,
    getMessagesArray: () => [{ getText: () => "x".repeat(1200) }],
  };
  const overflowModel = {
    getContextLength: async () => 1000,
    applyPromptTemplate: async () => "x".repeat(1200),
    countTokens: async (text) => text.length,
  };

  const overflow = await measureContextWindow(ctx, overflowModel);
  assert.equal(overflow.totalTokensInContext, 1200);
  assert.equal(overflow.modelRemainingContextLength, 0);
  assert.equal(overflow.contextOccupiedPercent, 100);

  const zeroContextModel = {
    getContextLength: async () => 0,
    applyPromptTemplate: async () => "",
    countTokens: async () => 0,
  };
  const zeroCtx = await measureContextWindow({ getLength: () => 0, getMessagesArray: () => [] }, zeroContextModel);
  assert.equal(zeroCtx.modelRemainingContextLength, 0);
  assert.equal(zeroCtx.contextOccupiedPercent, 100);
});

function createStatusMock() {
  const events = [];
  const subStatuses = [];
  const status = {
    events,
    subStatuses,
    removed: false,
    setState(state) {
      events.push(state);
    },
    remove() {
      this.removed = true;
    },
    addSubStatus(initial) {
      const sub = {
        events: [initial],
        removed: false,
        setState(state) {
          this.events.push(state);
        },
        remove() {
          this.removed = true;
        },
      };
      subStatuses.push(sub);
      return sub;
    },
  };
  return status;
}

test("chooseContextInjectionStrategy avoids double-counting originalUserPrompt when history is provided", async () => {
  const status = createStatusMock();
  let tokenizeCalled = false;
  const promptText = "a".repeat(300);
  const file = { name: "small.txt", type: "text/plain" };
  const history = {
    getLength: () => 1,
    getMessagesArray: () => [{ getText: () => promptText }],
  };
  const ctl = {
    abortSignal: new AbortController().signal,
    debug() {},
    getPluginConfig: () => ({ get: () => "en" }),
    createStatus: () => status,
    pullHistory: async () => {
      throw new Error("should not call pullHistory when history is passed");
    },
    client: {
      llm: {
        model: async () => ({
          getContextLength: async () => 1000,
          applyPromptTemplate: async () => promptText,
          countTokens: async (text) => text.length,
          tokenize: async (text) => {
            tokenizeCalled = true;
            return Array.from(text);
          },
        }),
      },
      files: {
        parseDocument: async () => ({ content: "b".repeat(100) }),
      },
    },
  };

  // Remaining = 700, occupied = 30%, target = 0.7 * 0.7 = 0.49, available = floor(700 * 0.49) = 343.
  // File is 100 tokens (fits in 343). Double-counting the 300-token prompt would have yielded 400 > 343 -> "retrieval".
  const strategy = await chooseContextInjectionStrategy(ctl, promptText, [file], history);
  assert.equal(strategy, "inject-full-content");
  assert.equal(tokenizeCalled, false);
  assert.equal(status.removed, false);
  assert.equal(status.events.at(-1).status, "done");
  assert.equal(status.subStatuses[0].removed, true);
});

test("chooseContextInjectionStrategy forces retrieval when context is full without parsing files", async () => {
  const status = createStatusMock();
  let parseCalled = false;
  const file = { name: "empty.txt", type: "text/plain" };
  const history = {
    getLength: () => 1,
    getMessagesArray: () => [{ getText: () => "x".repeat(1500) }],
  };
  const ctl = {
    abortSignal: new AbortController().signal,
    debug() {},
    getPluginConfig: () => ({ get: () => "en" }),
    createStatus: () => status,
    client: {
      llm: {
        model: async () => ({
          getContextLength: async () => 1000,
          applyPromptTemplate: async () => "x".repeat(1500),
          countTokens: async (text) => text.length,
          tokenize: async (text) => Array.from(text),
        }),
      },
      files: {
        parseDocument: async () => {
          parseCalled = true;
          return { content: "" };
        },
      },
    },
  };

  const strategy = await chooseContextInjectionStrategy(ctl, "", [file], history);
  assert.equal(strategy, "retrieval");
  assert.equal(parseCalled, false);
  assert.equal(status.removed, false);
  assert.equal(status.events.at(-1).status, "done");
});

test("chooseContextInjectionStrategy cleans up status and loadingStatus when parseDocument throws", async () => {
  const status = createStatusMock();
  const file = { name: "broken.pdf", type: "application/pdf" };
  const history = {
    getLength: () => 1,
    getMessagesArray: () => [{ getText: () => "summarize" }],
  };
  const ctl = {
    abortSignal: new AbortController().signal,
    debug() {},
    getPluginConfig: () => ({ get: () => "en" }),
    createStatus: () => status,
    client: {
      llm: {
        model: async () => ({
          getContextLength: async () => 8192,
          applyPromptTemplate: async () => "summarize",
          countTokens: async (text) => text.length,
          tokenize: async (text) => Array.from(text),
        }),
      },
      files: {
        parseDocument: async () => {
          throw new Error("parse failure");
        },
      },
    },
  };

  await assert.rejects(() => chooseContextInjectionStrategy(ctl, "summarize", [file], history), /parse failure/);
  assert.equal(status.subStatuses.length, 1);
  assert.equal(status.subStatuses[0].removed, true);
  assert.equal(status.removed, true);
});

test("promptPreprocessor preserves consumeFiles() on full-content injection and passes history with userMessage", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lms-toolbox-pp-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const docFile = { name: "notes.txt", type: "text/plain" };
  const imgFile = { name: "chart.png", type: "image" };

  let msgText = "Summarize the attached file";
  let msgFiles = [docFile, imgFile];
  const userMessage = {
    getText: () => msgText,
    replaceText: (nextText) => {
      msgText = nextText;
    },
    getFiles: () => [...msgFiles],
    consumeFiles: (_client, predicate) => {
      const consumed = [];
      const kept = [];
      for (const f of msgFiles) {
        if (predicate(f)) {
          consumed.push(f);
        } else {
          kept.push(f);
        }
      }
      msgFiles = kept;
      return consumed;
    },
  };

  const historyMessages = [];
  const history = {
    get length() {
      return historyMessages.length;
    },
    getLength: () => historyMessages.length,
    getMessagesArray: () => [...historyMessages],
    append: (msg) => {
      historyMessages.push(msg);
    },
    getAllFiles: () => historyMessages.flatMap((m) => m.getFiles()),
  };

  let templateSawUserMessage = false;
  const status = createStatusMock();
  const configValues = {
    defaultWorkspacePath: tmpDir,
    subAgentFrequency: "never",
    enableDebugMode: false,
    messageLanguage: "en",
    uiLanguageOverride: "auto",
    planMode: "off",
    enableSecondaryAgent: false,
    simpleSystemPrompt: true,
    retrievalLimit: 3,
    retrievalAffinityThreshold: 0.5,
  };

  const ctl = {
    abortSignal: new AbortController().signal,
    debug() {},
    getPluginConfig: () => ({ get: (key) => configValues[key] }),
    createStatus: () => status,
    pullHistory: async () => history,
    client: {
      llm: {
        model: async () => ({
          getContextLength: async () => 8192,
          applyPromptTemplate: async (ctx) => {
            assert.equal(ctx.getLength(), 1);
            templateSawUserMessage = ctx.getMessagesArray()[0].getText() === "Summarize the attached file";
            return "<|user|>Summarize the attached file<|end|>";
          },
          countTokens: async (text) => text.length,
          tokenize: async (text) => Array.from(text),
        }),
      },
      files: {
        parseDocument: async () => ({ content: "Hello from attached document." }),
      },
    },
  };

  const returned = await promptPreprocessor(ctl, userMessage);
  assert.equal(templateSawUserMessage, true);
  assert.equal(returned, userMessage);
  // Document file was consumed; image file was preserved.
  assert.deepEqual(userMessage.getFiles(), [imgFile]);
  assert.match(userMessage.getText(), /Hello from attached document\./);
  assert.match(userMessage.getText(), /Summarize the attached file/);
  assert.match(userMessage.getText(), /Current date and time at chat start:/);
});
