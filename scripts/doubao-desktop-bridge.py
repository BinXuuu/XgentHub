"""Xgent adapter for the separately installed doubao-client-mcp desktop bridge."""
import argparse
import contextlib
import hashlib
import json
import os
import re
from pathlib import Path
import subprocess
import sys
import time


@contextlib.contextmanager
def desktop_lock(state_dir):
    """The desktop window is shared by the Agent and MCP; never drive it concurrently."""
    state_dir.mkdir(parents=True, exist_ok=True)
    with (state_dir / "desktop.lock").open("a+b") as stream:
        stream.seek(0, 2)
        if stream.tell() == 0:
            stream.write(b"0")
            stream.flush()
        stream.seek(0)
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            raise RuntimeError("豆包桌面桥接正在处理其他请求，请稍后重试。")
        try:
            yield
        finally:
            stream.seek(0)
            if os.name == "nt":
                msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(stream, fcntl.LOCK_UN)


def ensure_client(api):
    state = api.tool_doubao_status()
    if not state.get("cdp_alive"):
        exe = api.CLIENT_EXE
        if not Path(exe).is_file():
            raise RuntimeError("没有找到豆包桌面版，请先安装桌面客户端。")
        options = {}
        if os.name == "nt":
            info = subprocess.STARTUPINFO()
            info.dwFlags |= subprocess.STARTF_USESHOWWINDOW
            info.wShowWindow = 0
            options.update(startupinfo=info, creationflags=subprocess.CREATE_NO_WINDOW)
        subprocess.Popen([exe, "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=9222"],
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **options)
        for _ in range(30):
            time.sleep(0.5)
            state = api.tool_doubao_status()
            if state.get("cdp_alive"):
                break
    if not state.get("cdp_alive"):
        raise RuntimeError("桌面连接未开启。请保存正在处理的任务，完全退出豆包后重试，以便启用本机连接端口。")
    if not state.get("usable"):
        raise RuntimeError("豆包桌面版尚未就绪，请在桌面窗口完成登录并打开聊天页。")
    return state


def state_path(state_dir, session):
    if not session:
        return None
    return state_dir / (hashlib.sha256(session.encode("utf-8")).hexdigest() + ".json")


def load_state(file):
    if file and file.exists():
        return json.loads(file.read_text(encoding="utf-8"))
    return {}


def save_state(file, state):
    if file:
        temp = file.with_suffix(".%s.tmp" % os.getpid())
        temp.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
        os.replace(temp, file)


def model_name(value):
    """Menu badges and prices are not part of the selectable model name."""
    return re.split(r"\s+(?:(?:小额免费|限时优惠|新上线|限时免费)|\d+(?:\.\d+)?\s*[x×])",
                    str(value or "").strip(), maxsplit=1)[0].strip()


def install_client_compat(api):
    original = api.DoubaoCDP

    class Client(original):
        def select_model(self, name, timeout=10):
            return super().select_model(model_name(name), timeout=timeout)

        def set_permission(self, name, timeout=15):
            # Switching environment can temporarily unmount the new-task controls.
            deadline = time.monotonic() + min(timeout, 10)
            while not self.current_permission() and time.monotonic() < deadline:
                time.sleep(0.25)
            # Keep the original strict check: never skip approval setup or elevate it.
            return super().set_permission(name, timeout=timeout)

    api.DoubaoCDP = Client


def read_models(api, mode, state_dir):
    """Read the execution mode's menu, rather than whichever chat is open."""
    with api.DoubaoCDP() as client:
        previous = client.current_conversation().get("conversation_id")
        previous_mode = client.current_mode()
        try:
            client.ensure_new_page(mode)
            items = client.list_models()
            models = list(dict.fromkeys(model_name(item) for item in items if model_name(item)))
            if not models:
                raise RuntimeError("没有读取到当前模式的模型，请检查豆包桌面端。")
            save_state(state_dir / ("models-" + mode + ".json"),
                       {"mode": mode, "models": models, "updated_at": time.time()})
            return [{"id": name, "name": name} for name in models]
        finally:
            if previous:
                client.open_conversation(previous)
            elif previous_mode and previous_mode != mode:
                client.ensure_new_page(previous_mode)


def run_turn(api, args, prompt):
    file = state_path(args.state_dir, args.session)
    previous = load_state(file)
    conversation = previous.get("conversation_id", "")
    if previous.get("status") == "running":
        result = api.tool_doubao_wait(conversation_id=conversation, timeout=300)
    elif previous.get("status") == "awaiting_choice":
        # Choose only the conversation belonging to this Xgent task.
        with api.DoubaoCDP() as client:
            client.open_conversation(conversation)
        result = api.tool_doubao_choose(choice=prompt.strip(), timeout=300)
    else:
        result = api.tool_doubao_ask(question=prompt, conversation_id=conversation,
                                    mode=args.mode, model=model_name(args.model), timeout=300,
                                    env="本地电脑" if args.mode == "work" and not conversation else "",
                                    permission="始终询问" if args.mode == "work" and not conversation else "")
    current = result.get("conversation_id") or conversation
    if current:
        save_state(file, {"conversation_id": current, "status": result.get("status", "done"), "updated_at": time.time()})
    if not result.get("ok"):
        if result.get("status") in ("running", "awaiting_choice"):
            hint = "任务仍在豆包桌面运行；下次消息仅继续查询本轮结果，不会重复发送。" if result["status"] == "running" else "请回复选项序号；工具权限仍需在豆包桌面窗口确认。"
            return (result.get("partial_answer") or result.get("error") or "") + "\n" + json.dumps(result.get("choices", []), ensure_ascii=False) + "\n" + hint
        raise RuntimeError(result.get("error") or "桌面桥接未返回结果")
    parts = [result.get("answer") or result.get("note") or "豆包已结束本轮，但没有返回文字。"]
    for artifact in result.get("artifacts", []):
        if artifact.get("path"):
            parts.append("产物：" + artifact["path"])
    if previous.get("status") == "running":
        parts.append("本次只查询了上一轮结果，未发送新的消息。")
    return "\n".join(parts)


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--session", default="")
    parser.add_argument("--state-dir", type=Path, required=True)
    parser.add_argument("--workspace", default="")
    parser.add_argument("--model", default="")
    parser.add_argument("--mode", choices=["work", "chat"], default="work")
    parser.add_argument("--models", action="store_true")
    parser.add_argument("--status", action="store_true")
    parser.add_argument("--mcp", action="store_true")
    args = parser.parse_args(argv)
    from doubao_client_mcp import server as api
    install_client_compat(api)
    if args.mcp:
        # The Agent and MCP share this cross-process lock, unlike the upstream thread-only lock.
        for name, function in list(api.DISPATCH.items()):
            def locked(values, cancel=None, function=function, name=name):
                with desktop_lock(args.state_dir):
                    if name == "doubao_launch":
                        return ensure_client(api)
                    if name != "doubao_status":
                        ensure_client(api)
                    return function(values, cancel)
            api.DISPATCH[name] = locked
        api.serve()
        return
    with desktop_lock(args.state_dir):
        if args.status:
            print(json.dumps(ensure_client(api), ensure_ascii=False))
            return
        ensure_client(api)
        if args.models:
            print(json.dumps(read_models(api, args.mode, args.state_dir), ensure_ascii=False))
            return
        prompt = sys.stdin.read()
        if not prompt.strip():
            raise RuntimeError("消息不能为空")
        print(run_turn(api, args, prompt))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
