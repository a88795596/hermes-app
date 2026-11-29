"""Dispatch mobile platform controls inside the adapter's authenticated profile."""

import asyncio
from copy import copy
from dataclasses import replace

from .commands import failure, output_result


async def execute_platform_command(adapter, event, name, stored_session_id=None):
    parts = event.text.split(maxsplit=1)
    args = parts[1].strip() if len(parts) > 1 else ""
    if name == "start":
        # Like a Telegram start ping, acknowledge the authenticated connection
        # without creating a model turn or rotating its session.
        return output_result("Hermes 已收到当前会话的启动请求。")
    if name == "sethome":
        if args and args != "inbox":
            return failure("使用 /sethome 将当前话题设为默认投递目标，或使用 /sethome inbox 恢复收件箱。")
        if args:
            event = copy(event)
            event.source = replace(event.source, chat_id="inbox", chat_name="Hermes 移动端收件箱")
        runner = adapter.gateway_runner
        secondary = (getattr(runner, "_profile_adapters", None) or {}).get(adapter._command_profile, {})
        if secondary.get(adapter.platform) is adapter:
            config = (getattr(runner, "_profile_configs", None) or {}).get(adapter._command_profile)
            if not config:
                return failure("找不到此档案的默认投递设置。")
            # The upstream handler persists to the current home and updates its
            # receiver's config. Preserve the primary profile's in-memory home.
            runner = copy(runner)
            runner.config = config
        return output_result(await runner._handle_set_home_command(event))
    if name == "pause":
        return output_result(await adapter.gateway_runner._handle_pause_command(event))
    if name == "platform":
        runner = adapter.gateway_runner
        secondary = (getattr(runner, "_profile_adapters", None) or {}).get(adapter._command_profile, {})
        if secondary.get(adapter.platform) is adapter:
            if args and args.lower() != "list":
                return failure("此档案由共享网关托管，平台重连由主机的档案管理器控制。")
            pending = (getattr(runner, "_profile_failed_platforms", None) or {}).get(adapter._command_profile, {})
            connected = "、".join(sorted(p.value for p in secondary))
            retrying = "、".join(sorted(p.value for p in pending))
            return output_result(f"已连接：{connected or '无'}\n等待重连：{retrying or '无'}")
        event = copy(event)
        event.content = event.text
        return output_result(await runner._handle_platform_command(event))
    if name == "handoff":
        return await request_handoff(adapter, stored_session_id or event.source.chat_id, args.lower())
    if name == "snapshot":
        return await asyncio.to_thread(snapshot, adapter._command_home, args)
    return failure("当前档案没有此命令。")


async def request_handoff(adapter, session_id, target):
    from gateway.delivery import resolve_delivery_transport
    from hermes_state import SessionDB

    runner = adapter.gateway_runner
    profile = adapter._command_profile
    if runner.adapters.get(adapter.platform) is adapter:
        config, adapters = runner.config, runner.adapters
    else:
        config, adapters = runner._handoff_resolve_scope(profile)
        if adapters.get(adapter.platform) is not adapter:
            return failure("找不到此档案的目标平台连接。")
    destinations = {}
    for platform in config.get_connected_platforms():
        if platform.value in {"api_server", "local", "relay", "webhook", "msgraph_webhook", "bark", "hermes_mobile"}:
            continue
        home = config.get_home_channel(platform)
        transport = resolve_delivery_transport(platform, config, adapters)
        if home and home.chat_id and transport:
            destinations[platform.value] = (platform, home, transport)
    if not target:
        if not destinations:
            return output_result("没有可接续的平台，请先在目标平台运行 /sethome。")
        return output_result("可接续的平台：" + "、".join(sorted(destinations)))
    if target not in destinations:
        return failure("该平台尚未连接或未设置默认频道。使用 /handoff 查看可选平台。")
    if session_id.isdecimal():
        return failure("目标平台会把纯数字解析为列表序号，无法按本会话编号接续。")

    def has_session():
        with SessionDB(db_path=adapter._command_home / "state.db", read_only=True) as db:
            return bool(db.get_session(session_id))

    if not await asyncio.to_thread(has_session):
        return failure("当前档案还没有这段会话的持久记录。")
    platform, home, transport = destinations[target]
    thread = getattr(home, "thread_id", None)
    content = f"Hermes App 请求在此接续会话。请有权限的管理员在此发送：\n/resume --cross-room {session_id}"
    try:
        sent = await transport.send(platform, str(home.chat_id), content, {"thread_id": str(thread)} if thread else None)
    except Exception:
        return failure("无法确认目标平台是否收到接续请求，请先查看目标频道。", unknown=True)
    if not getattr(sent, "success", False):
        return failure("目标平台未确认投递，请先查看目标频道。", unknown=True)
    return output_result(f"接续请求已发往 {target} 的默认频道，等待目标平台管理员确认。")


def snapshot(home, args):
    from hermes_cli.backup import create_quick_snapshot, list_quick_snapshots, prune_quick_snapshots

    action, _, value = args.partition(" ")
    value = value.strip()
    if action in ("", "list", "ls") and not value:
        rows = list_quick_snapshots(hermes_home=home)
        return output_result("\n".join(f"{row['id']}  {row.get('label', '')}" for row in rows) or "此档案没有快照。")
    if action == "create":
        if value and (not value[0].isalnum() or len(value.encode("utf-8")) > 120
                      or any(not (c.isalnum() or c in " _-") for c in value)):
            return failure("快照名称以文字或数字开头，可包含空格、下划线和连字符，最多 120 字节。")
        saved = create_quick_snapshot(label=value or None, hermes_home=home)
        if not saved:
            return output_result("当前档案没有需要快照的文件。")
        row = next((r for r in list_quick_snapshots(hermes_home=home) if r.get("id") == saved), None)
        if row is None:
            return failure(f"已生成快照编号 {saved}，尚未确认保存内容，请查看快照列表。", unknown=True)
        if row.get("failed_dbs") or row.get("oversized_skipped"):
            return failure(f"快照 {saved} 仅保存了部分文件，请在主机检查快照清单。")
        return output_result(f"已创建快照 {saved}。")
    if action == "prune":
        if value and (not value.isascii() or not value.isdecimal() or len(value) > 6):
            return failure("请输入非负的快照保留数量。")
        keep = int(value or "20")
        count = prune_quick_snapshots(keep=keep, hermes_home=home)
        return output_result(f"已清理 {count} 个旧快照，最多保留 {keep} 个。")
    if action in ("restore", "rewind"):
        return failure("恢复快照需要停止使用该档案的进程，请在 Hermes 主机上执行恢复。")
    return failure("用法：/snapshot list、/snapshot create 名称、/snapshot prune 保留数量。")
