/** Brief format for delegation: SUMMARY, CONTEXT, and ACCEPTANCE. */
export const DELEGATION_FORMAT_TEXT = `**SUMMARY:** 用一句话说明这次委派要得到什么结果；一次只委派一个明确目标。

**CONTEXT:** 交代接收者无法从任务本身获知、但会影响判断的事实，包括用户意图、已知发现、失败现象、范围与排除条件，以及相关约束。假设接收者看不到此前的对话：必要信息要写全，无关历史和重复内容要删掉。说明目标、范围与约束，不要预先规定内部实现步骤。写到接收者能够独立执行为止，不设长度限制，不要为了简短省略关键事实；同时避免加入与当前结果无关的背景。

**ACCEPTANCE:** 列出 1–2 项具体、可验证的结果，以及用什么证据核验，例如文件位置、引用的代码或测试结果。标准应与 SUMMARY 对应；多处证据可以服务于同一结果；如果需要更多互不相关的结果，就拆成多次委派。
`;

/** Leading line plus the brief format, used in subagent tool text. */
export const SUBAGENT_PROMPT_HINT = `所有委派目标都必须遵循此格式：

${DELEGATION_FORMAT_TEXT}`;

/** Prompt bullet that introduces the read-only lynx subagent. */
export const LYNX_AGENT_LINE = `- **lynx** — 只读代码库探索：查找实现、调用关系和结构，并提供可定位的代码依据。`;

/** Prompt bullet that introduces the read-only spider subagent. */
export const SPIDER_AGENT_LINE = `- **spider** — 只读网页调研：查找外部资料和 API 文档，并提供带 URL 的可核查依据。`;

/** Prompt bullet that introduces the beaver implementation subagent. */
export const BEAVER_AGENT_LINE = `- **beaver** — 代码实现：编写或修改代码、补充测试，并验证变更结果。`;

/** Prompt bullet that introduces the read-only eagle reviewer subagent. */
export const EAGLE_AGENT_LINE = `- **eagle** — 只读代码审查：识别有具体证据、足以影响合并决策的问题；**必须**通过加载 \`code-review\` skill 调用。`;

/** Prompt bullet that introduces the read-only kiwi analyst subagent. */
export const KIWI_AGENT_LINE = `- **kiwi** — 只读知识分析：整理和核验外部 URL、文档或 wiki 内容；**必须**通过加载相应的 wiki skill 调用。`;

/** Header and bullets that list the read-only leaf subagents. */
export const DELEGATION_LEAF_AGENTS_HEADER = `通过委派工具可以调用以下两个子 agent 收集信息：

${LYNX_AGENT_LINE}
${SPIDER_AGENT_LINE}
`;

/** Delegation rules: ask for findings only, then integrate them yourself. */
export const DELEGATION_DISCIPLINE_TEXT = `委派时遵守以下原则：

- 委派应**只**把可以从代码库或资料中查明的具体问题交给 lynx 或 spider，**不得**让它们评估最佳方案、调查整体策略，或替你做设计判断
- lynx 和 spider **只**负责返回发现及其依据；由你整合结果，完成自己的规划或实现。**不得**把实现工作或方案设计交给它们
- 彼此独立且都确实需要的搜索可以并行；依赖前一项结果的搜索**必须**等前一项完成后再进行
`;

/** Worked delegation example plus counterexamples, for leaf subagents. */
export const DELEGATION_LEAF_EXAMPLE = `代码库搜索示例：

**SUMMARY:** 找出 \`src/\` 下捕获异常后静默返回默认值的所有 catch 块。

**CONTEXT:** 用户反馈请求失败后没有日志，调用方却收到了看似有效的返回值。需要确认代码库中是否存在捕获异常后静默返回默认值的处理。

- 搜索范围：\`src/\` 下的所有源文件，包括回调函数和匿名函数。
- 匹配条件：catch 捕获异常后，既没有重新抛出异常，也没有通过现有日志机制记录异常，同时直接或间接向调用方返回 \`null\`、\`false\`、\`[]\`、\`{}\`、\`0\` 或空字符串等默认值。间接返回包括通过局部辅助函数或条件分支返回。
- 排除条件：始终重新抛出异常、返回明确错误或结果对象，或记录日志后有意恢复的 catch。
- 任务边界：这是一项只读代码库探索任务，只报告匹配代码及其依据，不修改文件，不提出错误处理方案。

**ACCEPTANCE:**
1. 对每个匹配项报告 \`path/to/file:line\`，引用 catch 语句和默认返回路径，并标明所在函数。
2. 对间接或条件返回，说明捕获的异常如何到达默认返回路径；如果没有匹配项，说明搜索范围和使用过的搜索方式。

---

常见反例：

反例一：上下文不足

> **SUMMARY:** ...
> **CONTEXT:** 这个问题可能与错误处理有关，请调查。
> **ACCEPTANCE:** ...
> 说明：没有说明现象、判断标准、排除条件或任务边界。

反例二：目标或验收不清

> **SUMMARY:** 调查代码库中的错误处理问题。
> **CONTEXT:** ...
> **ACCEPTANCE:** 报告调查结果。
> 说明：没有明确搜索范围、证据格式，以及间接返回是否算匹配。

反例三：越过信息收集边界

> **SUMMARY:** ...
> **CONTEXT:** 调查整个代码库的错误处理策略，并建议在哪里加日志、重新抛出异常或重设计兜底逻辑。
> **ACCEPTANCE:** ...
> 说明：这已经要求 agent 做方案设计，而不是收集事实。`;

/** Contract line that forbids echoing the injected message references. */
export const MSG_REF_NO_ECHO =
  "**不要在输出中复述消息引用（例如 `[m3]`）**——它们是运行时注入、用于上下文管理的行号前缀。";
