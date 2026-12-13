#!/usr/bin/env python3
"""Inspect RequestLog rows for the failing TraceID + recent failures."""
import sqlite3, json, sys

DB = "/home/z/my-project/db/custom.db"
TRACE = "1eb75493-022d-4558-a12c-7a3f49d46024"
REQ = "644e27c8-62b1-4941-8dd2-2e5267a06693"

conn = sqlite3.connect(DB)
conn.row_factory = sqlite3.Row
cur = conn.cursor()

# discover columns of RequestLog
cur.execute("PRAGMA table_info(RequestLog)")
cols = [r["name"] for r in cur.fetchall()]
print("RequestLog columns:", cols)

def dump(rows, label):
    print(f"\n=== {label} ({len(rows)} rows) ===")
    for r in rows:
        d = {c: r[c] for c in cols}
        # truncate long fields
        for k, v in d.items():
            if isinstance(v, str) and len(v) > 300:
                d[k] = v[:300] + "…"
        print(json.dumps(d, ensure_ascii=False, default=str))

# 1) rows matching trace or request id
if "traceId" in cols or "trace_id" in cols:
    tcol = "traceId" if "traceId" in cols else "trace_id"
    cur.execute(f"SELECT * FROM RequestLog WHERE {tcol} LIKE ?", (f"%{TRACE[:8]}%",))
    dump(cur.fetchall(), f"trace ~ {TRACE[:8]}")

cur.execute("SELECT * FROM RequestLog WHERE id LIKE ?", (f"%{REQ[:8]}%",))
dump(cur.fetchall(), f"request ~ {REQ[:8]}")

# 2) most recent 25 rows
order_col = "createdAt" if "createdAt" in cols else ("created_at" if "created_at" in cols else cols[0])
cur.execute(f"SELECT * FROM RequestLog ORDER BY {order_col} DESC LIMIT 25")
dump(cur.fetchall(), "latest 25")

# 3) error/status distribution last 24h
try:
    cur.execute(f"""
        SELECT status, COUNT(*) c, MIN(duration) mn, AVG(duration) av, MAX(duration) mx
        FROM RequestLog
        WHERE {order_col} > datetime('now', '-24 hours')
        GROUP BY status ORDER BY c DESC
    """)
    print("\n=== last-24h status distribution ===")
    for r in cur.fetchall():
        print(dict(r))
except Exception as e:
    print("dist query failed:", e)

conn.close()
