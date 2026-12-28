"""Scan a ledger range of Stellar pubnet (AWS public parquet archive) for Blend
pool submit() calls and for failed transactions carrying Error(Contract, #1207).

usage: scan.py <window-name> <date YYYY-MM-DD> <first> <last> [workers]

Set SCAN_OUT to write somewhere other than this folder's results/.

Writes results/<window>.jsonl (one line per submit call or 1207 failure) and
results/<window>.done.json (ledgers scanned, ledgers missing). Resumable: a
ledger already listed in results/<window>.ledgers is skipped.
"""
import concurrent.futures as cf, json, os, re, sys, time, urllib.request
import duckdb

BASE = "https://aws-public-blockchain.s3.us-east-2.amazonaws.com/v1.1/stellar/parquet/pubnet/v1"
ERR = re.compile(r'"error":\{"contract":(\d+)\}')
HERE = os.path.dirname(os.path.abspath(__file__))
TMP = os.environ.get("SCAN_TMP", "/dev/shm" if os.path.isdir("/dev/shm") else "/tmp")


def fetch(date, seq):
    url = f"{BASE}/date={date}/{seq}.parquet"
    for i in range(6):
        try:
            with urllib.request.urlopen(url, timeout=60) as r:
                return r.read()
        except Exception as e:
            if getattr(e, "code", None) == 404:
                return None
            time.sleep(2 + 3 * i)
    return None


def scan(date, seq):
    raw = fetch(date, seq)
    if raw is None:
        return seq, None
    path = os.path.join(TMP, f"eg-{seq}.parquet")
    with open(path, "wb") as f:
        f.write(raw)
    try:
        c = duckdb.connect()
        submits = c.execute(f"""
          select l.closed_at, t.transaction_hash, t.successful, o.body, [d.topics for d in t.diagnostic_events]
          from (select closed_at, unnest(transactions) t from '{path}') l, unnest(l.t.operations) u(o)
          where o.type = 'invoke_host_function' and o.body like '%"function_name":"submit"%'
        """).fetchall()
        err1207 = c.execute(f"""
          select l.closed_at, t.transaction_hash, [d.topics || ' :: ' || d.data for d in t.diagnostic_events]
          from (select closed_at, unnest(transactions) t from '{path}') l
          where not t.successful
            and list_contains([d.topics like '%"contract":1207%' for d in t.diagnostic_events], true)
        """).fetchall()
    finally:
        os.remove(path)
    out = []
    for closed_at, h, ok, body, topics in submits:
        fn = json.loads(body)["invoke_host_function"]["host_function"].get("invoke_contract")
        if not fn or fn.get("function_name") != "submit":
            continue
        types = []
        try:
            for req in fn["args"][3]["vec"]:
                m = {e["key"]["symbol"]: e["val"] for e in req["map"]}
                types.append(int(m["request_type"]["u32"]))
        except Exception:
            pass
        code = None
        if not ok:
            for tp in topics or []:
                mm = ERR.search(tp or "")
                if mm:
                    code = int(mm.group(1))
        out.append(dict(kind="submit", ledger=seq, at=str(closed_at), tx=h, pool=fn["contract_address"],
                        ok=ok, contract_error=code, request_types=types))
    for closed_at, h, events in err1207:
        calls = [e for e in events if '"fn_call"' in e and '"symbol":"submit"' in e.split(" :: ")[0]]
        out.append(dict(kind="err1207", ledger=seq, at=str(closed_at), tx=h, submit_calls=len(calls),
                        first_submit_call=(calls[0][:400] if calls else None)))
    return seq, out


def main():
    name, date, a, b = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
    workers = int(sys.argv[5]) if len(sys.argv) > 5 else 24
    res = os.environ.get("SCAN_OUT") or os.path.join(HERE, "results")
    os.makedirs(res, exist_ok=True)
    done_path = os.path.join(res, f"{name}.ledgers")
    done = set(int(x) for x in open(done_path).read().split()) if os.path.exists(done_path) else set()
    todo = [s for s in range(a, b + 1) if s not in done]
    missing = []
    t0 = time.time()
    with open(os.path.join(res, f"{name}.jsonl"), "a") as out, open(done_path, "a") as dl, \
            cf.ThreadPoolExecutor(workers) as ex:
        for i, (seq, rows) in enumerate(ex.map(lambda s: scan(date, s), todo), 1):
            if rows is None:
                missing.append(seq)
                continue
            for r in rows:
                out.write(json.dumps(r) + "\n")
            dl.write(f"{seq}\n")
            if i % 100 == 0:
                out.flush(); dl.flush()
                print(f"{name}: {i}/{len(todo)} ledgers, {time.time() - t0:.0f}s", flush=True)
    scanned = len(done) + len(todo) - len(missing)
    json.dump(dict(window=name, date=date, first=a, last=b, scanned=scanned, missing=missing),
              open(os.path.join(res, f"{name}.done.json"), "w"), indent=1)
    print(json.dumps(dict(window=name, scanned=scanned, missing=len(missing))))


if __name__ == "__main__":
    main()
