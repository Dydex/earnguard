"""Find every address whose Blend Positions entry in one pool changed on one UTC day.

usage: scan.py <date YYYY-MM-DD> <pool contract id> [workers] [max_ledgers]

Reads the AWS public Stellar archive (one parquet file per ledger) and writes
results/<date>.jsonl, one line per address: {address, ledger, entry} with the
last change seen that day, plus results/<date>.done.json.
"""
import concurrent.futures as cf, json, os, re, sys, time, urllib.parse, urllib.request
import duckdb

BUCKET = "https://aws-public-blockchain.s3.us-east-2.amazonaws.com"
PREFIX = "v1.1/stellar/parquet/pubnet/v1"
HERE = os.path.dirname(os.path.abspath(__file__))
TMP = os.environ.get("SCAN_TMP", "/dev/shm" if os.path.isdir("/dev/shm") else "/tmp")


def get(url, tries=6):
    for i in range(tries):
        try:
            with urllib.request.urlopen(url, timeout=60) as r:
                return r.read()
        except Exception as e:
            if getattr(e, "code", None) == 404:
                return None
            time.sleep(2 + 3 * i)
    return None


def ledgers_of(date, cap=None):
    """List the ledger files of one day (S3 ListObjectsV2, 1000 keys a page)."""
    out, token = [], None
    while True:
        q = {"list-type": "2", "prefix": f"{PREFIX}/date={date}/"}
        if token:
            q["continuation-token"] = token
        body = get(f"{BUCKET}/?{urllib.parse.urlencode(q)}")
        if body is None:
            raise RuntimeError(f"cannot list {date}")
        text = body.decode()
        out += [int(k) for k in re.findall(r"<Key>[^<]*/(\d+)\.parquet</Key>", text)]
        m = re.search(r"<NextContinuationToken>([^<]+)</NextContinuationToken>", text)
        if not m or (cap and len(out) >= cap):
            return sorted(out)
        token = m.group(1)


def scan(date, seq, pool):
    raw = get(f"{BUCKET}/{PREFIX}/date={date}/{seq}.parquet")
    if raw is None:
        return seq, None
    path = os.path.join(TMP, f"ex-{seq}.parquet")
    with open(path, "wb") as f:
        f.write(raw)
    try:
        rows = duckdb.connect().execute(f"""
          select ch.entry_data
          from (select unnest(transactions) t from '{path}') l, unnest(l.t.operations) u(o), unnest(o.ledger_entry_changes) v(ch)
          where l.t.successful and ch.ledger_entry_type = 'contract_data'
            and ch.change_type in ('created', 'updated', 'restored')
            and ch.entry_data like '%"contract":"{pool}"%' and ch.entry_data like '%"symbol":"Positions"%'
        """).fetchall()
    finally:
        os.remove(path)
    found = []
    for (entry,) in rows:
        cd = json.loads(entry)["contract_data"]
        key = cd["key"].get("vec") or []
        if cd.get("contract") == pool and len(key) == 2 and key[0].get("symbol") == "Positions" and "address" in key[1]:
            found.append((key[1]["address"], cd["val"]))
    return seq, found


def main():
    date, pool = sys.argv[1], sys.argv[2]
    workers = int(sys.argv[3]) if len(sys.argv) > 3 else 32
    cap = int(sys.argv[4]) if len(sys.argv) > 4 else None
    seqs = ledgers_of(date, cap)[:cap]
    res = os.path.join(HERE, "results")
    os.makedirs(res, exist_ok=True)
    last, missing, t0 = {}, [], time.time()
    with cf.ThreadPoolExecutor(workers) as ex:
        for i, (seq, found) in enumerate(ex.map(lambda s: scan(date, s, pool), seqs), 1):
            if found is None:
                missing.append(seq)
                continue
            for addr, val in found:
                if addr not in last or last[addr]["ledger"] <= seq:
                    last[addr] = {"address": addr, "ledger": seq, "entry": val}
            if i % 1000 == 0:
                print(f"{date}: {i}/{len(seqs)} ledgers, {len(last)} addresses, {time.time() - t0:.0f}s", flush=True)
    with open(os.path.join(res, f"{date}.jsonl"), "w") as f:
        for r in sorted(last.values(), key=lambda r: r["address"]):
            f.write(json.dumps(r) + "\n")
    meta = dict(date=date, pool=pool, ledgers=len(seqs), first=seqs[0] if seqs else None, last=seqs[-1] if seqs else None,
                missing=missing, addresses=len(last), seconds=round(time.time() - t0))
    json.dump(meta, open(os.path.join(res, f"{date}.done.json"), "w"), indent=1)
    print(json.dumps({k: v for k, v in meta.items() if k != "missing"} | {"missing": len(missing)}))


if __name__ == "__main__":
    main()
