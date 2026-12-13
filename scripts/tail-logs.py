#!/usr/bin/env python3
"""Show the last N RequestLog rows in human time."""
import sqlite3, json, sys
from datetime import datetime, timezone, timedelta

DB = "/home/z/my-project/db/custom.db"
N = int(sys.argv[1]) if len(sys.argv) > 1 else 20

conn = sqlite3.connect(DB)
conn.row_factory = sqlite3.Row
cur = conn.cursor()
cur.execute("SELECT * FROM RequestLog ORDER BY createdAt DESC LIMIT ?", (N,))
IST = timezone(timedelta(hours=5, minutes=30))
for r in cur.fetchall():
    t = datetime.fromtimestamp(r["createdAt"] / 1000, IST).strftime("%H:%M:%S")
    print(f"{t}  {r['status']:8} {str(r['model']):12} {str(r['durationMs']):>7}ms  {(r['error'] or '')[:160]}")
conn.close()
