import { useEffect, useMemo, useState } from "react";
import { ModelPicker } from "./ModelPicker";
import { defaultModelLabel, useDefaultModel } from "../hooks/useDefaultModel";
import { api, ApiError } from "../api/client";
import type { AgentDescriptor, ChatConversation, McpServerDefinition, ModelOption } from "../api/types";
import { confirmDialog } from "../utils/dialog";
import { loginIssue } from "../utils/agentAccount";
import { useModalKeyboard } from "../hooks/useModalKeyboard";

interface Props {
  agents: AgentDescriptor[];
  onClose: () => void;
  onCreated: (chat: ChatConversation) => void;
}

export function NewChatModal({ agents, onClose, onCreated }: Props) {
  const availableAgents = useMemo(() => agents.filter((agent) => agent.configured && !agent.disconnected), [agents]);
  const [agentId, setAgentId] = useState(availableAgents[0]?.id ?? "");
  const [title, setTitle] = useState("");
  const [model, setModel] = useState("");
  const [modelOptions, setModelOptions] = useState<ModelOption[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [mcpServers, setMcpServers] = useState<McpServerDefinition[]>([]);
  const [mcpServerIds, setMcpServerIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const selectedAgent = agents.find((agent) => agent.id === agentId);
  const defaultModel = useDefaultModel(selectedAgent);
  async function requestClose() {
    if (submitting) return;
    if (title.trim() && !(await confirmDialog("已填写的聊天名称和设置不会保存。", { title: "放弃创建聊天？", confirmText: "放弃创建" }))) return;
    onClose();
  }
  useModalKeyboard(() => void requestClose());

  useEffect(() => {
    api
      .listMcpServers()
      .then((list) => setMcpServers(list.filter((item) => item.enabled)))
      .catch(() => {});
  }, []);

  function toggleMcpServer(id: string) {
    setMcpServerIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  }

  useEffect(() => {
    setMcpServerIds(selectedAgent?.role?.mcpServerIds ?? []);
    setModel(selectedAgent?.role?.model ?? "");
    setModelOptions([]);
    setLoadingModels(false);
    if (!selectedAgent?.supportsModelSelection) return;
    let cancelled = false;
    setLoadingModels(true);
    api
      .listModels(selectedAgent.id)
      .then((opts) => {
        if (!cancelled) setModelOptions(opts);
      })
      .catch((err) => { if (!cancelled) setError(`模型加载失败：${(err as Error).message}，可重新选择 Agent 重试。`); })
      .finally(() => {
        if (!cancelled) setLoadingModels(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId]);

  async function submit() {
    if (!agentId) {
      setError("请选择 Agent 或底座");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const chat = await api.createChat({
        agentId,
        title: title.trim() || undefined,
        model: model.trim() || undefined,
        mcpServerIds: selectedAgent?.supportsMcp && mcpServerIds.length > 0 ? mcpServerIds : undefined,
      });
      onCreated(chat);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "创建失败");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="modal-overlay" onMouseDown={() => void requestClose()}>
      <div className="modal-card" role="dialog" aria-modal="true" aria-label="新建聊天" onMouseDown={(event) => event.stopPropagation()}>
        <div className="chat-modal-head">
          <h2>新建聊天</h2>
          <button className="btn btn-ghost btn-sm" type="button" disabled={submitting} onClick={() => void requestClose()}>
            关闭
          </button>
        </div>
        <div className="form-grid">
          <label>
            <span>Agent / 底座</span>
            <select className="field" value={agentId} onChange={(event) => setAgentId(event.target.value)}>
              {availableAgents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.role ? `${agent.role.icon ? `${agent.role.icon} ` : ""}${agent.name}（Agent · ${agent.role.baseAgentName}）` : agent.name}
                  {loginIssue(agent, agents) ? `（${loginIssue(agent, agents)}）` : ""}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>聊天名称</span>
            <input
              className="field"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              placeholder="可以不填：用你发的第一句话起名"
              onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing && !submitting) void submit(); }}
              autoFocus
            />
          </label>
          {selectedAgent && selectedAgent.kind !== "mock" && (
            <label>
              <span>模型（可选，留空用默认）</span>
              <ModelPicker
                value={model}
                onChange={setModel}
                options={selectedAgent.supportsModelSelection ? modelOptions : []}
                loading={selectedAgent.supportsModelSelection && loadingModels}
                defaultLabel={defaultModelLabel(defaultModel)}
              />
            </label>
          )}
          {selectedAgent?.supportsMcp && mcpServers.length > 0 && (
            <label>
              <span>MCP server（可选，这次聊天能用到的几个）</span>
              <div className="multi-agent-plan-skills">
                {mcpServers.map((server) => (
                  <label key={server.id} className="multi-agent-plan-skill-chip">
                    <input type="checkbox" checked={mcpServerIds.includes(server.id)} onChange={() => toggleMcpServer(server.id)} />
                    <span>{server.name}</span>
                  </label>
                ))}
              </div>
            </label>
          )}
        </div>
        {error && <div className="form-error">{error}</div>}
        <div className="modal-actions">
          <button className="btn" type="button" disabled={submitting} onClick={() => void requestClose()}>
            取消
          </button>
          <button className="btn btn-primary" type="button" onClick={submit} disabled={submitting || availableAgents.length === 0}>
            {submitting ? "创建中..." : "创建聊天"}
          </button>
        </div>
      </div>
    </div>
  );
}
