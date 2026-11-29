import { useState } from "react";
import { MessageCircleQuestion } from "lucide-react";
import { api } from "../../api/client";
import type { Approval, UserQuestion } from "../../api/types";
import { errorDialog } from "../../utils/dialog";

const OTHER = "__other__";

/** 一个问题的输入：有选项就单选 / 多选（可加「其它」），没选项就自己填。 */
function QuestionField({
  question,
  value,
  other,
  onChange,
  onOther,
  disabled,
}: {
  question: UserQuestion;
  value: string[];
  other: string;
  onChange: (next: string[]) => void;
  onOther: (text: string) => void;
  disabled: boolean;
}) {
  const hasOptions = question.options.length > 0;
  const inputType = question.secret ? "password" : question.numeric ? "number" : "text";
  const toggle = (label: string) => {
    if (question.multiple) onChange(value.includes(label) ? value.filter((item) => item !== label) : [...value, label]);
    else onChange([label]);
  };
  return (
    <fieldset className="question-field" disabled={disabled}>
      <legend>
        {question.header && <span className="question-header">{question.header}</span>}
        {question.question}
        {question.required && <span className="question-required"> *</span>}
      </legend>
      {hasOptions && (
        <div className="question-options">
          {question.options.map((option) => (
            <label key={option.label} className={`question-option ${value.includes(option.label) ? "on" : ""}`}>
              <input
                type={question.multiple ? "checkbox" : "radio"}
                name={question.id}
                checked={value.includes(option.label)}
                onChange={() => toggle(option.label)}
              />
              <span>
                <strong>{option.label}</strong>
                {option.description && <small>{option.description}</small>}
              </span>
            </label>
          ))}
          {question.allowOther && (
            <label className={`question-option ${value.includes(OTHER) ? "on" : ""}`}>
              <input type={question.multiple ? "checkbox" : "radio"} name={question.id} checked={value.includes(OTHER)} onChange={() => toggle(OTHER)} />
              <span>
                <strong>其它</strong>
                <small>自己写</small>
              </span>
            </label>
          )}
        </div>
      )}
      {(!hasOptions || value.includes(OTHER)) && (
        <input
          className="field"
          type={inputType}
          autoComplete="off"
          placeholder={question.secret ? "输入后不会保存在记录里" : hasOptions ? "写下你的答案" : "你的回答"}
          value={other}
          onChange={(event) => onOther(event.target.value)}
        />
      )}
    </fieldset>
  );
}

/** Agent 中途问你问题（带问题的审批）：选好或填好后「回答」，也可以「跳过」让它自己判断。 */
export function QuestionCard({ approval }: { approval: Approval }) {
  const questions = approval.questions ?? [];
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [others, setOthers] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const pending = approval.status === "pending";

  function collect(): Record<string, string[]> {
    const answers: Record<string, string[]> = {};
    for (const question of questions) {
      const chosen = picked[question.id] ?? [];
      const other = (others[question.id] ?? "").trim();
      const list = question.options.length ? chosen.filter((item) => item !== OTHER) : [];
      if ((!question.options.length || chosen.includes(OTHER)) && other) list.push(other);
      answers[question.id] = list;
    }
    return answers;
  }

  const answers = collect();
  const missing = questions.filter((q) => q.required && !(answers[q.id]?.length));

  async function submit(skip: boolean) {
    setBusy(true);
    try {
      await api.decideApproval(approval.id, approval.taskId, skip ? "deny" : "approve_once", undefined, skip ? undefined : answers);
    } catch (err) {
      void errorDialog(err, skip ? "没能跳过" : "回答没发出去");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="approval-card question-card">
      <div className="approval-head">
        <MessageCircleQuestion size={16} aria-hidden="true" />
        <strong style={{ fontSize: 13 }}>{approval.reason || "Agent 想问你"}</strong>
        <span style={{ marginLeft: "auto", fontSize: 11, color: "var(--text-faint)" }}>
          {new Date(approval.createdAt).toLocaleString("zh-CN", { hour12: false })}
        </span>
      </div>
      {pending ? (
        <>
          <div className="question-list">
            {questions.map((question) => (
              <QuestionField
                key={question.id}
                question={question}
                value={picked[question.id] ?? []}
                other={others[question.id] ?? ""}
                disabled={busy}
                onChange={(next) => setPicked((prev) => ({ ...prev, [question.id]: next }))}
                onOther={(text) => setOthers((prev) => ({ ...prev, [question.id]: text }))}
              />
            ))}
          </div>
          <div className="approval-actions question-actions">
            <button className="btn btn-primary btn-sm" disabled={busy || missing.length > 0} onClick={() => void submit(false)} title={missing.length ? "还有问题没回答" : undefined}>
              回答
            </button>
            <button className="btn btn-sm" disabled={busy} onClick={() => void submit(true)}>
              跳过，让它自己判断
            </button>
          </div>
        </>
      ) : (
        <div className="question-resolved">
          {approval.status === "denied" ? (
            <span>已跳过{approval.note ? ` · ${approval.note}` : ""}</span>
          ) : (
            questions.map((question) => (
              <div key={question.id}>
                <span>{question.header || question.question}：</span>
                <strong>{(approval.answers?.[question.id] ?? []).join("、") || "（没填）"}</strong>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
