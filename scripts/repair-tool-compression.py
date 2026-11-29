"""Enable in-place compaction for an existing mobile-bound Hermes tool session."""

import argparse
from contextlib import closing
import json
from pathlib import Path
import sqlite3

from hermes_state import SessionDB
from hermes_state_local import POLICY_PREFIX
from hermes_state_mutation_guards import require_idle
from hermes_state_mutation_prepared import local_snapshot


def repair(connection, db, session_id, profile, apply):
    row = connection.execute("SELECT value FROM state_meta WHERE key=?", (POLICY_PREFIX + session_id,)).fetchone()
    if row is None:
        raise ValueError("找不到此会话的 Hermes 配置。")
    receipt = json.loads(row[0])
    if receipt["session_id"] != session_id or Path(receipt["profile_id"]).resolve() != profile:
        raise ValueError("会话配置与 Connector 绑定不匹配。")
    policy = receipt["policy"]
    config = json.loads(policy["config_json"])
    if policy["source"] != "tool" or config.get("compression", {}).get("in_place") is not False:
        return "无需更改"
    snapshot = local_snapshot(db, connection, session_id)
    require_idle(db, connection, list({session_id, snapshot["target"]}))
    if not apply:
        return "需要原地压缩"
    # Frozen launch config belongs to this logical session. Fence any summary already
    # in preparation, just as Hermes fences its own session policy mutations.
    config["compression"]["in_place"] = True
    connection.execute("UPDATE state_meta SET value=json_set(value, '$.policy.config_json', ?) WHERE key=?",
                       (json.dumps(config, ensure_ascii=False), POLICY_PREFIX + session_id))
    connection.execute("UPDATE sessions SET runtime_revision=runtime_revision+1 WHERE id=?", (session_id,))
    return "已启用原地压缩"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--connector-db", required=True, type=Path)
    parser.add_argument("--hermes-home", required=True, type=Path)
    parser.add_argument("--topic", required=True)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    profile = args.hermes_home.resolve(strict=True)
    with closing(sqlite3.connect(args.connector_db.resolve(strict=True).as_uri() + "?mode=ro", uri=True)) as spool:
        binding = spool.execute("SELECT session_id, profile_id, transport FROM bindings WHERE topic_id=?",
                                (args.topic,)).fetchone()
    if not binding or binding[2] not in (None, "canonical") or Path(binding[1]).resolve() != profile:
        raise ValueError("未找到属于此 Hermes 档案的标准会话绑定。")
    with closing(SessionDB((profile / "state.db").resolve(strict=True), read_only=not args.apply)) as db:
        if args.apply:
            print(db._execute_write(lambda conn: repair(conn, db, binding[0], profile, True)))
        else:
            with db._read_ctx() as conn:
                print(repair(conn, db, binding[0], profile, False))


if __name__ == "__main__":
    main()
