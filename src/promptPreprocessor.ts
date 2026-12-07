import {
  text,
  type Chat,
  type ChatMessage,
  type FileHandle,
  type LLMDynamicHandle,
  type PredictionProcessStatusController,
  type PromptPreprocessorController,
} from "@lmstudio/sdk";
import { readFile, writeFile } from "fs/promises";
import { dirname, join } from "path";
import { pluginConfigSchematics } from "./config";
import { TOOLS_DOCUMENTATION, TOOLS_DOCUMENTATION_LITE } from "./toolsDocumentation";
import { getPersistedState, savePersistedState } from "./stateManager";
import { getDict } from "./locales/i18n";

type DocumentContextInjectionStrategy = "none" | "inject-full-content" | "retrieval";

export function getSubAgentDocsCandidatePaths(currentWorkingDirectory: string): string[] {
  return [
    join(dirname(__dirname), "subagent_docs.md"),
    join(dirname(__dirname), "instructions", "subagent_docs.md"),
    join(currentWorkingDirectory, "instructions", "subagent_docs.md"),
    join(currentWorkingDirectory, "subagent_docs.md"),
  ];
}

export function getDateTimeContext(
  now = new Date(),
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
): string {
  const localDateTime = new Intl.DateTimeFormat("en", {
    dateStyle: "full",
    timeStyle: "long",
    timeZone,
  }).format(now);

  return `Current date and time at chat start:\n- UTC: ${now.toISOString()}\n- Local (${timeZone}): ${localDateTime}`;
}

export async function promptPreprocessor(ctl: PromptPreprocessorController, userMessage: ChatMessage) {
  const userPrompt = userMessage.getText();
  
  // 1. RAG / Context Injection Logic
  const history = await ctl.pullHistory();

  // Check if this is the first turn (history is empty) before appending
  let isFirstTurn = false;
  if (Array.isArray(history)) {
    isFirstTurn = history.length === 0;
  } else if ("messages" in history && Array.isArray((history as any).messages)) {
    isFirstTurn = (history as any).messages.length === 0;
  } else if ("length" in history && typeof (history as any).length === "number") {
    isFirstTurn = (history as any).length === 0;
  } else {
    // Fallback: If we can't verify, we default to assuming it's the first turn 
    // to ensure docs are loaded at least once, but this may cause the "always load" issue
    // if the object structure is unexpected. 
    // However, moving this check before append() makes it much more likely to be correct.
    isFirstTurn = true; 
  }

  history.append(userMessage);
  
  const newFiles = userMessage.getFiles(ctl.client).filter(f => f.type !== "image");
  const files = history.getAllFiles(ctl.client).filter(f => f.type !== "image");

  let processingResult: string | ChatMessage | null = null;

  if (newFiles.length > 0) {
    const strategy = await chooseContextInjectionStrategy(ctl, userPrompt, newFiles, history);
    if (strategy === "inject-full-content") {
      processingResult = await prepareDocumentContextInjection(ctl, userMessage);
    } else if (strategy === "retrieval") {
      processingResult = await prepareRetrievalResultsContextInjection(ctl, userPrompt, files);
    }
  } else if (files.length > 0) {
    processingResult = await prepareRetrievalResultsContextInjection(ctl, userPrompt, files);
  }

  // Determine the current content after RAG processing
  let currentContent: string;
  if (processingResult) {
      if (typeof processingResult === 'string') {
          currentContent = processingResult;
      } else {
          // It's a ChatMessage
          currentContent = processingResult.getText();
      }
  } else {
      currentContent = userPrompt;
  }

  // --- Delegation & Safety Instructions (Every Turn) ---
  const pluginConfig = ctl.getPluginConfig(pluginConfigSchematics);
  const defaultWorkspacePath = pluginConfig.get("defaultWorkspacePath");
  const frequency = pluginConfig.get("subAgentFrequency");
  const debugMode = pluginConfig.get("enableDebugMode");

  // Layer 2: resolve runtime dictionary from user-selected language
  const messageLanguage = pluginConfig.get("messageLanguage");
  const rt = getDict(messageLanguage).runtime;

  // Persist uiLanguageOverride to state file so i18n.ts can read it synchronously on next boot.
  const uiLanguageOverride = pluginConfig.get("uiLanguageOverride");
  try {
    const state = await getPersistedState(defaultWorkspacePath);
    if (state.uiLanguageOverride !== uiLanguageOverride) {
      state.uiLanguageOverride = uiLanguageOverride;
      await savePersistedState(state);
      ctl.debug(`[i18n] uiLanguageOverride saved: "${uiLanguageOverride}". Restart the plugin to apply the new UI language.`);
    }
  } catch (e) {
    ctl.debug("[i18n] Failed to persist uiLanguageOverride.", e);
  }

  // --- Plan Mode Instructions ---
  const planMode = pluginConfig.get("planMode");
  
  let planHint = "";
  
  if (planMode === "always") {
      planHint = rt.planHintAlways;
  } else if (planMode === "when_useful") {
      planHint = rt.planHintWhenUseful;
  }


  let delegationHint = "";

  if (frequency === "always") {
      delegationHint = rt.delegationHintAlways;
  } else if (frequency === "when_useful") {
      delegationHint = rt.delegationHintWhenUseful;
      
      if (debugMode) {
          delegationHint += rt.delegationHintWhenUsefulDebug;
      }

  } else if (frequency === "hard_tasks") {
      delegationHint = rt.delegationHintHardTasks;
  }

  // Append the hint to the user message (effective system instruction for this turn)
  if (delegationHint) {
      currentContent += delegationHint;
  }

  // Append plan hint if enabled
  if (planHint) {
      currentContent += planHint;
  }


  // --- Sub-Agent Documentation Injection (Startup OR On-Enable) ---
  const enableSecondary = pluginConfig.get("enableSecondaryAgent");
  const state = await getPersistedState(defaultWorkspacePath);

  // Reset the injection flag on the first turn of a new conversation
  if (isFirstTurn) {
      state.subAgentDocsInjected = false;
      await savePersistedState(state);
  }

  if (enableSecondary && !state.subAgentDocsInjected) {
      const { currentWorkingDirectory } = state;
      const candidatePaths = getSubAgentDocsCandidatePaths(currentWorkingDirectory);

      let docsInjected = false;
      for (const subAgentDocsPath of candidatePaths) {
          try {
              const docsContent = await readFile(subAgentDocsPath, "utf-8");
              if (docsContent && docsContent.trim().length > 0) {
                  // Prepend or Append? Append to ensure it's fresh context.
                  currentContent += `\n\n---\n\n${docsContent}\n\n---\n\n`;
                  ctl.debug(`subagent_docs.md injected into context from: ${subAgentDocsPath}`);

                  // Update state so we don't inject again for this session/workspace
                  state.subAgentDocsInjected = true;
                  await savePersistedState(state);
                  docsInjected = true;
                  break;
              }
          } catch (e) {
              // Keep trying fallback paths.
          }
      }

      if (!docsInjected) {
          ctl.debug("subagent_docs.md not found or failed to load from plugin/workspace paths. Skipping injection.");
      }
  }

  // 2. Tools Documentation & Memory Injection (Startup Only)
  if (isFirstTurn) {
    const simpleSystemPrompt = pluginConfig.get("simpleSystemPrompt");
    let injectionContent = simpleSystemPrompt ? TOOLS_DOCUMENTATION_LITE : TOOLS_DOCUMENTATION;

    try {
        const { currentWorkingDirectory } = state;
        const candidateStartupPaths = [
            join(currentWorkingDirectory, ".beledarian", "startup.md"),
            join(currentWorkingDirectory, "instructions", "startup.md"),
            join(currentWorkingDirectory, "startup.md"),
        ];

        let startupContent = "";
        let usedStartupPath = "";
        for (const startupPath of candidateStartupPaths) {
            try {
                startupContent = await readFile(startupPath, "utf-8");
                usedStartupPath = dirname(startupPath);
                ctl.debug(`startup.md loaded from: ${startupPath}`);
                break;
            } catch (e) {
                // Keep trying
            }
        }

        if (startupContent) {
            const filesToRead = startupContent.split('\n').map(f => f.trim()).filter(f => f);

            for (const file of filesToRead) {
                // Try relative to startup.md folder first, then relative to CWD
                const candidateFilePaths = [
                    join(usedStartupPath, file),
                    join(currentWorkingDirectory, file),
                ];

                let loaded = false;
                for (const filePath of candidateFilePaths) {
                    try {
                        const fileContent = await readFile(filePath, "utf-8");
                        if (fileContent.trim().length > 0) {
                            injectionContent = `\n\n---\n\n${fileContent}\n\n---\n\n${injectionContent}`;
                            ctl.debug(`${file} loaded and injected into context from ${filePath}.`);
                            loaded = true;
                            break;
                        }
                    } catch (e) {
                        // Keep trying
                    }
                }
                if (!loaded) {
                    ctl.debug(`Failed to load ${file} from startup.md.`);
                }
            }
        }
    } catch (e) {
        ctl.debug("No startup.md file found or failed to load.");
    }

    currentContent = `${getDateTimeContext()}\n\n---\n\n${injectionContent}\n\n---\n\n${currentContent}`;
  }

  // Update message count and memory
  try {
    state.messageCount++;
    await savePersistedState(state);

    // Auto-summary disabled due to SDK type mismatch
    // if (state.messageCount % 10 === 0) { ... }
  } catch (e) {
    ctl.debug("Failed to update message count or memory.", e);
  }

  // Update userMessage in place and return the ChatMessage object so any
  // consumeFiles() removals from prepareDocumentContextInjection are preserved by the SDK.
  if (currentContent !== userMessage.getText()) {
    userMessage.replaceText(currentContent);
  }

  return userMessage;
}

async function prepareRetrievalResultsContextInjection(
  ctl: PromptPreprocessorController,
  originalUserPrompt: string,
  files: Array<FileHandle>,
): Promise<string> {
  const pluginConfig = ctl.getPluginConfig(pluginConfigSchematics);
  const retrievalLimit = pluginConfig.get("retrievalLimit");
  const retrievalAffinityThreshold = pluginConfig.get("retrievalAffinityThreshold");

  // process files if necessary

  const statusSteps = new Map<FileHandle, PredictionProcessStatusController>();

  // Layer 2: resolve runtime dict for status messages
  const rtRetrieve = getDict(
    ctl.getPluginConfig(pluginConfigSchematics).get("messageLanguage")
  ).runtime;

  const retrievingStatus = ctl.createStatus({
    status: "loading",
    text: rtRetrieve.statusLoadingEmbeddingModel,
  });
  let retrievalStatusFinalized = false;

  try {
    // Using the same model as rag-v1
    const model = await ctl.client.embedding.model("nomic-ai/nomic-embed-text-v1.5-GGUF", {
      signal: ctl.abortSignal,
    });
    retrievingStatus.setState({
      status: "loading",
      text: rtRetrieve.statusRetrievingCitations,
    });
    const result = await ctl.client.files.retrieve(originalUserPrompt, files, {
      embeddingModel: model,
      // Affinity threshold: 0.6 not implemented in SDK retrieve options directly usually, 
      // but we filter below.
      limit: retrievalLimit,
      signal: ctl.abortSignal,
      onFileProcessList(filesToProcess) {
        for (const file of filesToProcess) {
          statusSteps.set(
            file,
            retrievingStatus.addSubStatus({
              status: "waiting",
              text: `Process ${file.name} for retrieval`,
            }),
          );
        }
      },
      onFileProcessingStart(file) {
        statusSteps
          .get(file)!
          .setState({ status: "loading", text: `Processing ${file.name} for retrieval` });
      },
      onFileProcessingEnd(file) {
        statusSteps
          .get(file)!
          .setState({ status: "done", text: `Processed ${file.name} for retrieval` });
      },
      onFileProcessingStepProgress(file, step, progressInStep) {
        const verb = step === "loading" ? "Loading" : step === "chunking" ? "Chunking" : "Embedding";
        statusSteps.get(file)!.setState({
          status: "loading",
          text: `${verb} ${file.name} for retrieval (${(progressInStep * 100).toFixed(1)}%)`,
        });
      },
    });

    result.entries = result.entries.filter(entry => entry.score > retrievalAffinityThreshold);

    // inject retrieval result into the "processed" content
    let processedContent = "";
    const numRetrievals = result.entries.length;
    if (numRetrievals > 0) {
      // retrieval occured and got results
      // show status
      retrievingStatus.setState({
        status: "done",
        text: rtRetrieve.statusRetrievedCitations(numRetrievals),
      });
      retrievalStatusFinalized = true;
      ctl.debug("Retrieval results", result);
      // add results to prompt
      processedContent += rtRetrieve.citationPrefix;
      let citationNumber = 1;
      result.entries.forEach(result => {
        const completeText = result.content;
        processedContent += rtRetrieve.citationEntry(citationNumber, completeText);
        citationNumber++;
      });
      await ctl.addCitations(result);
      processedContent += rtRetrieve.citationSuffix(originalUserPrompt);
    } else {
      // retrieval occured but no relevant citations found
      retrievingStatus.setState({
        status: "canceled",
        text: rtRetrieve.statusNoRelevantCitations,
      });
      retrievalStatusFinalized = true;
      ctl.debug("No relevant citations found for user query");
      processedContent =
        rtRetrieve.noRelevantCitationsNote + `\n\nUser Query:\n\n${originalUserPrompt}`;
    }
    ctl.debug("Processed content", processedContent);

    return processedContent;
  } finally {
    if (!retrievalStatusFinalized) {
      retrievingStatus.remove();
    }
  }
}

async function prepareDocumentContextInjection(
  ctl: PromptPreprocessorController,
  input: ChatMessage,
): Promise<ChatMessage> {
  const documentInjectionSnippets: Map<FileHandle, string> = new Map();
  const files = input.consumeFiles(ctl.client, file => file.type !== "image");
  for (const file of files) {
    // This should take no time as the result is already in the cache
    const { content } = await ctl.client.files.parseDocument(file, {
      signal: ctl.abortSignal,
    });

    ctl.debug(text`
      Strategy: inject-full-content. Injecting full content of file '${file}' into the
      context. Length: ${content.length}.
    `);
    documentInjectionSnippets.set(file, content);
  }

  let formattedFinalUserPrompt = "";

  // Layer 2: resolve runtime dict for document injection strings
  const rtDoc = getDict(
    ctl.getPluginConfig(pluginConfigSchematics).get("messageLanguage")
  ).runtime;

  if (documentInjectionSnippets.size > 0) {
    formattedFinalUserPrompt += rtDoc.documentInjectionHeader;

    for (const [fileHandle, snippet] of documentInjectionSnippets) {
      formattedFinalUserPrompt += rtDoc.documentInjectionFileBlock(fileHandle.name, snippet);
    }

    formattedFinalUserPrompt += rtDoc.documentInjectionSuffix(input.getText());
  }

  input.replaceText(formattedFinalUserPrompt);
  return input;
}

export function isPromptTemplateError(error: unknown): boolean {
  if (
    error &&
    typeof error === "object" &&
    "name" in error &&
    (error as { name?: unknown }).name === "AbortError"
  ) {
    return false;
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /jinja|raise_exception|no user query|chat template|template error|roles must alternate|role.*not supported|invalid role|unexpected role/i.test(
    message,
  );
}

export async function measureContextWindow(ctx: Chat, model: LLMDynamicHandle) {
  const modelContextLength = await model.getContextLength();
  let totalTokensInContext = 0;

  if (ctx.getLength() > 0) {
    try {
      const currentContextFormatted = await model.applyPromptTemplate(ctx);
      totalTokensInContext = await model.countTokens(currentContextFormatted);
    } catch (error) {
      if (!isPromptTemplateError(error)) {
        throw error;
      }
      // Some Jinja prompt templates throw (e.g. "No user query found in messages.")
      // when the history has no non-empty user message. Fall back to summing message tokens.
      for (const msg of ctx.getMessagesArray()) {
        const msgText = msg.getText();
        if (msgText.length > 0) {
          totalTokensInContext += await model.countTokens(msgText);
        }
        if (typeof msg.getToolCallRequests === "function") {
          for (const req of msg.getToolCallRequests()) {
            const serialized = JSON.stringify(req);
            if (serialized && serialized.length > 0) {
              totalTokensInContext += await model.countTokens(serialized);
            }
          }
        }
        if (typeof msg.getToolCallResults === "function") {
          for (const res of msg.getToolCallResults()) {
            if (res.content && res.content.length > 0) {
              totalTokensInContext += await model.countTokens(res.content);
            }
          }
        }
      }
    }
  }

  const modelRemainingContextLength = Math.max(0, modelContextLength - totalTokensInContext);
  const contextOccupiedPercent =
    modelContextLength > 0 ? Math.min(100, (totalTokensInContext / modelContextLength) * 100) : 100;
  return {
    totalTokensInContext,
    modelContextLength,
    modelRemainingContextLength,
    contextOccupiedPercent,
  };
}

export async function chooseContextInjectionStrategy(
  ctl: PromptPreprocessorController,
  originalUserPrompt: string,
  files: Array<FileHandle>,
  history?: Chat,
): Promise<DocumentContextInjectionStrategy> {
  // Layer 2: runtime dict for strategy-choice status messages
  const rtStrategy = getDict(
    ctl.getPluginConfig(pluginConfigSchematics).get("messageLanguage")
  ).runtime;

  const status = ctl.createStatus({
    status: "loading",
    text: rtStrategy.statusDecidingStrategy,
  });
  let statusFinalized = false;

  try {
    const model = await ctl.client.llm.model();
    const historyIncludesCurrentPrompt = Boolean(history);
    const ctx = history ?? (await ctl.pullHistory());

    // Measure the context window
    const {
      totalTokensInContext,
      modelContextLength,
      modelRemainingContextLength,
      contextOccupiedPercent,
    } = await measureContextWindow(ctx, model);

    ctl.debug(
      `Context measurement result:\n\n` +
        `\tTotal tokens in context: ${totalTokensInContext}\n` +
        `\tModel context length: ${modelContextLength}\n` +
        `\tModel remaining context length: ${modelRemainingContextLength}\n` +
        `\tContext occupied percent: ${contextOccupiedPercent.toFixed(2)}%\n`,
    );

    if (modelRemainingContextLength <= 0) {
      const chosenStrategy: DocumentContextInjectionStrategy = "retrieval";
      ctl.debug(
        `Chosen context injection strategy: '${chosenStrategy}'. ` +
          `No remaining context window available (${modelRemainingContextLength} tokens).`,
      );
      status.setState({
        status: "done",
        text: rtStrategy.statusStrategyChosen(
          chosenStrategy,
          "Retrieval is optimal for the size of content provided",
        ),
      });
      statusFinalized = true;
      return chosenStrategy;
    }

    // Get token count of provided files
    let totalFileTokenCount = 0;
    let totalReadTime = 0;
    let totalTokenizeTime = 0;
    for (const file of files) {
      const startTime = performance.now();

      const loadingStatus = status.addSubStatus({
        status: "loading",
        text: rtStrategy.statusLoadingParser(file.name),
      });
      let actionProgressing = "Reading";
      let parserIndicator = "";

      let content: string;
      try {
        ({ content } = await ctl.client.files.parseDocument(file, {
          signal: ctl.abortSignal,
          onParserLoaded: parser => {
            loadingStatus.setState({
              status: "loading",
              text: `${parser.library} loaded for ${file.name}...`,
            });
            if (parser.library !== "builtIn") {
              actionProgressing = "Parsing";
              parserIndicator = ` with ${parser.library}`;
            }
          },
          onProgress: progress => {
            loadingStatus.setState({
              status: "loading",
              text: `${actionProgressing} file ${file.name}${parserIndicator}... (${(
                progress * 100
              ).toFixed(2)}%)`,
            });
          },
        }));
      } finally {
        loadingStatus.remove();
      }

      totalReadTime += performance.now() - startTime;

      // tokenize file content
      const startTokenizeTime = performance.now();
      totalFileTokenCount += await model.countTokens(content);
      totalTokenizeTime += performance.now() - startTokenizeTime;
      if (totalFileTokenCount > modelRemainingContextLength) {
        break;
      }
    }
    ctl.debug(`Total file read time: ${totalReadTime.toFixed(2)} ms`);
    ctl.debug(`Total tokenize time: ${totalTokenizeTime.toFixed(2)} ms`);

    // Calculate incremental token count to inject.
    // When `history` already includes the current userMessage, `originalUserPrompt`
    // is already counted in `totalTokensInContext`, so avoid double-counting it.
    ctl.debug(`Original User Prompt: ${originalUserPrompt}`);
    const userPromptTokenCount = historyIncludesCurrentPrompt
      ? 0
      : (await model.tokenize(originalUserPrompt)).length;
    const totalAdditionalTokenCount = totalFileTokenCount + userPromptTokenCount;

    // Calculate the available context tokens
    const contextOccupiedFraction = Math.min(1, Math.max(0, contextOccupiedPercent / 100));
    const targetContextUsePercent = 0.7;
    const targetContextUsage = targetContextUsePercent * (1 - contextOccupiedFraction);
    const availableContextTokens = Math.max(
      0,
      Math.floor(modelRemainingContextLength * targetContextUsage),
    );

    // Debug log
    ctl.debug("Strategy Calculation:");
    ctl.debug(`\tTotal Tokens in All Files: ${totalFileTokenCount}`);
    ctl.debug(`\tTotal Tokens in User Prompt (uncounted): ${userPromptTokenCount}`);
    ctl.debug(`\tModel Context Remaining: ${modelRemainingContextLength} tokens`);
    ctl.debug(`\tContext Occupied: ${contextOccupiedPercent.toFixed(2)}%`);
    ctl.debug(`\tAvailable Tokens: ${availableContextTokens}\n`);

    if (totalAdditionalTokenCount > availableContextTokens) {
      const chosenStrategy: DocumentContextInjectionStrategy = "retrieval";
      ctl.debug(
        `Chosen context injection strategy: '${chosenStrategy}'. Total additional token count: ` +
          `${totalAdditionalTokenCount} > ${
            targetContextUsage * 100
          }% * available context tokens: ${availableContextTokens}`,
      );
      status.setState({
        status: "done",
        text: rtStrategy.statusStrategyChosen(
          chosenStrategy,
          "Retrieval is optimal for the size of content provided",
        ),
      });
      statusFinalized = true;
      return chosenStrategy;
    }

    const chosenStrategy: DocumentContextInjectionStrategy = "inject-full-content";
    status.setState({
      status: "done",
      text: rtStrategy.statusStrategyChosen(
        chosenStrategy,
        "All content can fit into the context",
      ),
    });
    statusFinalized = true;
    return chosenStrategy;
  } finally {
    if (!statusFinalized) {
      status.remove();
    }
  }
}
