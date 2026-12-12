"""按配置档案检查并清理已终止的投递，默认以只读方式打开队列。"""

import argparse
import json
from pathlib import Path
import sqlite3
import time

from .spool import _database


def maintain(path: Path, profile: str, *, days=30, include_failed=False, apply=False) -> dict:
    if not profile.strip() or type(days) is not int or days < 1:
        raise ValueError("请指定配置档案和至少一天的保留期")
    cutoff = time.time() - days * 86400
    usage, terminal, released = {}, [], []
    with _database(path, read_only=not apply) as db:
        db.execute("BEGIN IMMEDIATE" if apply else "BEGIN")
        if "terminal_at" not in {row[1] for row in db.execute("PRAGMA table_info(delivery_state)")}:
            raise ValueError("请先用新版插件打开队列，旧数据的保留期从升级时开始")
        db.row_factory = sqlite3.Row
        rows = db.execute("""SELECT d.delivery_id, s.state, s.terminal_at,
                length(CAST(d.text AS BLOB)) AS text_bytes,
                COALESCE(SUM(length(a.content)), 0) AS attachment_bytes
            FROM deliveries d JOIN delivery_state s USING (delivery_id)
            LEFT JOIN attachments a USING (delivery_id)
            WHERE d.profile_ref = ? GROUP BY d.delivery_id ORDER BY d.rowid""", (profile,))
        for row in rows:
            state = row["state"]
            total = usage.setdefault(state, {"count": 0, "text_bytes": 0, "attachment_bytes": 0})
            total["count"] += 1
            total["text_bytes"] += row["text_bytes"]
            total["attachment_bytes"] += row["attachment_bytes"]
            if state in ("cancelled", "failed"):
                eligible = (state == "cancelled" or include_failed) and (
                    row["terminal_at"] is not None and row["terminal_at"] <= cutoff)
                terminal.append({**row, "eligible": eligible})

        # 先读完再删，避免遍历游标时修改同一张表。失败项只有显式放弃重试才释放。
        if apply:
            for entry in terminal:
                if entry["eligible"]:
                    params = (entry["delivery_id"],)
                    released.extend(row[0] for row in db.execute(
                        "SELECT attachment_id FROM attachments WHERE delivery_id = ?", params))
                    db.execute("DELETE FROM deliveries WHERE delivery_id = ?", params)
    return {"profile": profile, "days": days, "applied": apply, "usage": usage, "terminal": terminal,
            "released_attachment_ids": released}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--queue", required=True, type=Path)
    parser.add_argument("--profile", required=True)
    parser.add_argument("--days", type=int, default=30)
    parser.add_argument("--include-failed", action="store_true", help="放弃失败项的所有后续重试")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--dry-run", action="store_true", help="只查看清理计划（默认）")
    mode.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    print(json.dumps(maintain(args.queue, args.profile, days=args.days, include_failed=args.include_failed,
                              apply=args.apply), ensure_ascii=False, indent=2))
