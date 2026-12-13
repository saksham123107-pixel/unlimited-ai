#!/usr/bin/env python3
"""Inject / remove the mock 429 credential in the Setting table (for rotation smoke)."""
import sqlite3, sys

DB = "/home/z/my-project/db/custom.db"
KEY = "upstreamApiKeys"

def run(mode: str):
    conn = sqlite3.connect(DB)
    cur = conn.cursor()
    if mode == "inject":
        val = "sk-rotation-test-credential|http://127.0.0.1:9999"
        cur.execute("INSERT OR REPLACE INTO Setting (id, key, value) VALUES (?, ?, ?)", (f"setting-{KEY}", KEY, val))
        print("injected:", val)
    elif mode == "clear":
        cur.execute("DELETE FROM Setting WHERE key = ?", (KEY,))
        print("cleared upstreamApiKeys")
    else:
        cur.execute("SELECT key, value FROM Setting WHERE key LIKE 'upstream%'")
        for r in cur.fetchall():
            print(r)
    conn.commit()
    conn.close()

if __name__ == "__main__":
    run(sys.argv[1] if len(sys.argv) > 1 else "show")
