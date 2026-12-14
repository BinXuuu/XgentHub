import argparse
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("bridge", Path(__file__).with_name("doubao-desktop-bridge.py"))
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)


class BridgeTests(unittest.TestCase):
    def test_follow_up_resumes_only_its_own_conversation(self):
        calls = []

        class Fake:
            @staticmethod
            def tool_doubao_ask(**kwargs):
                calls.append(kwargs)
                return {"ok": True, "status": "done", "answer": "ok", "conversation_id": kwargs["conversation_id"] or "conversation-" + str(len(calls))}

        with tempfile.TemporaryDirectory() as root:
            args = argparse.Namespace(state_dir=Path(root), session="task:a", model="", mode="work")
            bridge.run_turn(Fake, args, "first")
            bridge.run_turn(Fake, args, "next")
            args.session = "task:b"
            bridge.run_turn(Fake, args, "other task")
            self.assertEqual([call["conversation_id"] for call in calls], ["", "conversation-1", ""])
            self.assertEqual(calls[0]["permission"], "始终询问")
            self.assertEqual(calls[1]["permission"], "")
            self.assertEqual(calls[1]["env"], "")

    def test_badges_and_rates_are_not_model_names(self):
        cases = {"自动 小额免费": "自动", "豆包 2.1 Pro 0.65x": "豆包 2.1 Pro",
                 "GLM 5.4 新上线 0.80x": "GLM 5.4", "Kimi K3.1 Pro 高速 1.44x": "Kimi K3.1 Pro 高速",
                 "DeepSeek V4.1 Flash 限时优惠 0.01x": "DeepSeek V4.1 Flash", "专家": "专家"}
        for value, expected in cases.items():
            self.assertEqual(bridge.model_name(value), expected)

    def test_model_query_uses_work_mode_and_restores_previous_conversation(self):
        calls = []
        class Client:
            def __enter__(self): return self
            def __exit__(self, *args): pass
            def current_conversation(self): return {"conversation_id": "user-chat"}
            def current_mode(self): return "chat"
            def ensure_new_page(self, mode): calls.append(("mode", mode))
            def list_models(self): return ["自动 小额免费", "豆包 2.1 Pro 0.65x"]
            def open_conversation(self, conversation): calls.append(("restore", conversation))
        with tempfile.TemporaryDirectory() as root:
            api = argparse.Namespace(DoubaoCDP=Client)
            models = bridge.read_models(api, "work", Path(root))
            self.assertEqual(models[0]["id"], "自动")
            self.assertEqual(calls, [("mode", "work"), ("restore", "user-chat")])
            self.assertEqual(bridge.load_state(Path(root) / "models-work.json")["models"], ["自动", "豆包 2.1 Pro"])

    def test_existing_tasks_with_decorated_model_names_still_run(self):
        calls = []
        class Fake:
            @staticmethod
            def tool_doubao_ask(**kwargs):
                calls.append(kwargs)
                return {"ok": True, "answer": "ok"}
        with tempfile.TemporaryDirectory() as root:
            args = argparse.Namespace(state_dir=Path(root), session="task", model="自动 小额免费", mode="work")
            bridge.run_turn(Fake, args, "test")
            self.assertEqual(calls[0]["model"], "自动")

    def test_client_waits_for_permission_controls_and_normalizes_selection(self):
        class Client:
            def __init__(self): self.reads = 0
            def current_permission(self):
                self.reads += 1
                return "始终询问" if self.reads > 1 else ""
            def set_permission(self, name, timeout=15):
                return {"permission": name}
            def select_model(self, name, timeout=10): return name
        api = argparse.Namespace(DoubaoCDP=Client)
        bridge.install_client_compat(api)
        with patch.object(bridge.time, "sleep"):
            client = api.DoubaoCDP()
            self.assertEqual(client.set_permission("始终询问")["permission"], "始终询问")
            self.assertGreater(client.reads, 1)
            self.assertEqual(client.select_model("自动 小额免费"), "自动")

    def test_pending_task_is_waited_for_without_resending_prompt(self):
        class Fake:
            @staticmethod
            def tool_doubao_wait(**kwargs):
                return {"ok": True, "answer": "finished"}

        with tempfile.TemporaryDirectory() as root:
            args = argparse.Namespace(state_dir=Path(root), session="task", model="", mode="work")
            file = bridge.state_path(args.state_dir, args.session)
            bridge.save_state(file, {"conversation_id": "existing", "status": "running"})
            answer = bridge.run_turn(Fake, args, "never send this twice")
            self.assertIn("finished", answer)
            self.assertEqual(bridge.load_state(file)["conversation_id"], "existing")
            self.assertEqual(bridge.load_state(file)["status"], "done")

    def test_shared_desktop_lock_rejects_concurrent_agent_or_mcp_request(self):
        with tempfile.TemporaryDirectory() as root:
            with bridge.desktop_lock(Path(root)):
                with self.assertRaisesRegex(RuntimeError, "正在处理其他请求"):
                    with bridge.desktop_lock(Path(root)):
                        self.fail("second request must not manipulate the shared desktop")


if __name__ == "__main__":
    unittest.main()
