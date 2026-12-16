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

/** Contract line that forbids echoing the injected message references. */
export const MSG_REF_NO_ECHO =
  "**不要在输出中复述消息引用（例如 `[m3]`）**——它们是运行时注入、用于上下文管理的行号前缀。";
