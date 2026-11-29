import type { UserQuestion } from "../types.ts";

// Agent 中途向你提问的几种格式 → Xgent 统一的问题卡片（UserQuestion），回答后再换回各自要的格式。
// 现在接了：Codex 的 request_user_input、MCP 服务器的 elicitation（表单 / 打开网页）。

type Json = Record<string, any>;

export interface QuestionRequest {
  title: string;
  reason: string;
  questions: UserQuestion[];
}

/** Codex request_user_input：每个问题带几个选项，可以再允许「其它」。 */
export function fromCodexUserInput(params: Json): QuestionRequest {
  const list: Json[] = Array.isArray(params?.questions) ? params.questions : [];
  const questions: UserQuestion[] = list.map((q, index) => {
    const options = Array.isArray(q?.options)
      ? q.options.map((o: Json) => ({ label: String(o?.label ?? ""), description: String(o?.description ?? "") })).filter((o: { label: string }) => o.label)
      : [];
    return {
      id: String(q?.id ?? `q${index + 1}`),
      header: String(q?.header ?? ""),
      question: String(q?.question ?? ""),
      options,
      // 没有选项就只能自己填；有选项时看 Codex 允不允许「其它」。
      allowOther: options.length === 0 || Boolean(q?.isOther),
      secret: Boolean(q?.isSecret),
      // 不想答就整体「跳过」，单个问题不能空着交。
      required: true,
    };
  });
  const title = questions.length === 1 ? questions[0]!.question || questions[0]!.header : `Codex 想问你 ${questions.length} 个问题`;
  return { title: title || "Codex 想问你问题", reason: "Codex 想先听听你的意见再继续", questions };
}

export function toCodexUserInputResponse(answers: Record<string, string[]> | null): { answers: Record<string, { answers: string[] }> } {
  const result: Record<string, { answers: string[] }> = {};
  for (const [id, list] of Object.entries(answers ?? {})) if (list.length) result[id] = { answers: list };
  return { answers: result };
}

const BOOLEAN_OPTIONS = [
  { label: "是", description: "" },
  { label: "否", description: "" },
];

/**
 * MCP elicitation → 问题。返回 null 表示看不懂这个格式（交给调用方按「取消」处理）。
 * toContent 把回答换回 MCP 要的 content（按字段类型转成数字、布尔、数组）。
 */
export function fromMcpElicitation(params: Json): (QuestionRequest & { toContent(answers: Record<string, string[]>): Json }) | null {
  const server = String(params?.serverName ?? "MCP");
  const message = String(params?.message ?? "").trim();
  if (params?.mode === "url") {
    const url = String(params?.url ?? "");
    return {
      title: `MCP「${server}」要你打开一个网页完成操作`,
      reason: `MCP「${server}」请求`,
      questions: [
        {
          id: "done",
          header: "打开网页",
          question: [message, url].filter(Boolean).join("\n"),
          options: [{ label: "已完成", description: "在网页里做完了，让它继续" }],
          allowOther: false,
          secret: false,
          required: true,
        },
      ],
      toContent: () => ({}),
    };
  }
  const schema = params?.requestedSchema;
  const properties: Json = schema && typeof schema === "object" && schema.properties && typeof schema.properties === "object" ? schema.properties : null;
  if (!properties) return null;
  const required = new Set<string>(Array.isArray(schema.required) ? schema.required.map(String) : []);
  // 选项显示的文字 → 真正要回传的值（oneOf / anyOf 的 const 和 title 不一样时用）。
  const valueMaps = new Map<string, Map<string, unknown>>();
  const kinds = new Map<string, string>();
  const questions: UserQuestion[] = [];

  for (const [key, raw] of Object.entries(properties)) {
    const field: Json = raw && typeof raw === "object" ? raw : {};
    const header = String(field.title ?? key);
    const question = String(field.description ?? field.title ?? key);
    const base = { id: key, header, question, secret: false, required: required.has(key) };
    const enumOptions = (source: Json | undefined): { label: string; value: unknown }[] => {
      if (!source) return [];
      if (Array.isArray(source.enum)) {
        const names: unknown[] = Array.isArray(source.enumNames) ? source.enumNames : [];
        return source.enum.map((value: unknown, i: number) => ({ label: String(names[i] ?? value), value }));
      }
      const list = Array.isArray(source.oneOf) ? source.oneOf : Array.isArray(source.anyOf) ? source.anyOf : [];
      return list.filter((o: Json) => o && "const" in o).map((o: Json) => ({ label: String(o.title ?? o.const), value: o.const }));
    };

    if (field.type === "boolean") {
      kinds.set(key, "boolean");
      questions.push({ ...base, options: BOOLEAN_OPTIONS, allowOther: false });
      continue;
    }
    if (field.type === "array") {
      const options = enumOptions(field.items);
      kinds.set(key, "array");
      valueMaps.set(key, new Map(options.map((o) => [o.label, o.value])));
      questions.push({ ...base, options: options.map((o) => ({ label: o.label, description: "" })), allowOther: options.length === 0, multiple: true });
      continue;
    }
    const options = enumOptions(field);
    if (options.length) {
      kinds.set(key, "enum");
      valueMaps.set(key, new Map(options.map((o) => [o.label, o.value])));
      questions.push({ ...base, options: options.map((o) => ({ label: o.label, description: "" })), allowOther: false });
      continue;
    }
    const numeric = field.type === "number" || field.type === "integer";
    kinds.set(key, numeric ? "number" : "string");
    questions.push({ ...base, options: [], allowOther: true, numeric });
  }
  if (!questions.length) return null;

  return {
    title: message || `MCP「${server}」要你填写信息`,
    reason: `MCP「${server}」要你填写信息`,
    questions,
    toContent(answers) {
      const content: Json = {};
      for (const question of questions) {
        const list = answers[question.id] ?? [];
        if (!list.length) continue;
        const kind = kinds.get(question.id);
        const map = valueMaps.get(question.id);
        if (kind === "boolean") content[question.id] = list[0] === "是";
        else if (kind === "number") content[question.id] = Number(list[0]);
        else if (kind === "array") content[question.id] = list.map((label) => (map?.has(label) ? map.get(label) : label));
        else if (kind === "enum") content[question.id] = map?.has(list[0]!) ? map.get(list[0]!) : list[0];
        else content[question.id] = list[0];
      }
      return content;
    },
  };
}
