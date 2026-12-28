"""Read one UTC day of a Blend pool's history from its ledger entry changes.

usage: scan.py <date YYYY-MM-DD> <pool contract id> [workers] [max_ledgers]

Reads the AWS public Stellar archive (one parquet file per ledger) and writes
  results/<date>.jsonl       one line per address whose Positions entry changed:
                             {address, ledger, entry}, the last change that day
  results/<date>.util.jsonl  one line per ledger where a reserve's ResData changed:
                             {ledger, at, asset, b_supply, b_rate, d_supply, d_rate, util_bps}
  results/<date>.done.json   ledgers read and missing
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
          select l.closed_at, ch.entry_data
          from (select closed_at, unnest(transactions) t from '{path}') l, unnest(l.t.operations) u(o), unnest(o.ledger_entry_changes) v(ch)
          where l.t.successful and ch.ledger_entry_type = 'contract_data'
            and ch.change_type in ('created', 'updated', 'restored')
            and ch.entry_data like '%"contract":"{pool}"%'
            and (ch.entry_data like '%"symbol":"Positions"%' or ch.entry_data like '%"symbol":"ResData"%')
        """).fetchall()
    finally:
        os.remove(path)
    found, util = [], {}
    for closed_at, entry in rows:
        cd = json.loads(entry)["contract_data"]
        key = cd["key"].get("vec") or []
        if cd.get("contract") != pool or len(key) != 2 or "address" not in key[1]:
            continue
        if key[0].get("symbol") == "Positions":
            found.append((key[1]["address"], cd["val"]))
        elif key[0].get("symbol") == "ResData":
            v = {e["key"]["symbol"]: e["val"] for e in cd["val"]["map"]}
            n = lambda k: int(next(iter(v[k].values())))
            b = n("b_supply") * n("b_rate")
            d = n("d_supply") * n("d_rate")
            # Several changes in one ledger: the last one written is the ledger's closing state.
            util[key[1]["address"]] = dict(ledger=seq, at=str(closed_at), asset=key[1]["address"], b_supply=n("b_supply"),
                                           b_rate=n("b_rate"), d_supply=n("d_supply"), d_rate=n("d_rate"),
                                           util_bps=(d * 10_000 // b) if b else 0)
    return seq, (found, list(util.values()))


def main():
    date, pool = sys.argv[1], sys.argv[2]
    workers = int(sys.argv[3]) if len(sys.argv) > 3 else 32
    cap = int(sys.argv[4]) if len(sys.argv) > 4 else None
    seqs = ledgers_of(date, cap)[:cap]
    res = os.path.join(HERE, "results")
    os.makedirs(res, exist_ok=True)
    last, utils, missing, t0 = {}, [], [], time.time()
    with cf.ThreadPoolExecutor(workers) as ex:
        for i, (seq, got) in enumerate(ex.map(lambda s: scan(date, s, pool), seqs), 1):
            if got is None:
                missing.append(seq)
                continue
            found, util = got
            utils += util
            for addr, val in found:
                if addr not in last or last[addr]["ledger"] <= seq:
                    last[addr] = {"address": addr, "ledger": seq, "entry": val}
            if i % 1000 == 0:
                print(f"{date}: {i}/{len(seqs)} ledgers, {len(last)} addresses, {time.time() - t0:.0f}s", flush=True)
    with open(os.path.join(res, f"{date}.jsonl"), "w") as f:
        for r in sorted(last.values(), key=lambda r: r["address"]):
            f.write(json.dumps(r) + "\n")
    with open(os.path.join(res, f"{date}.util.jsonl"), "w") as f:
        for r in sorted(utils, key=lambda r: (r["ledger"], r["asset"])):
            f.write(json.dumps(r) + "\n")
    meta = dict(date=date, pool=pool, ledgers=len(seqs), first=seqs[0] if seqs else None, last=seqs[-1] if seqs else None,
                missing=missing, addresses=len(last), reserve_changes=len(utils), seconds=round(time.time() - t0))
    json.dump(meta, open(os.path.join(res, f"{date}.done.json"), "w"), indent=1)
    print(json.dumps({k: v for k, v in meta.items() if k != "missing"} | {"missing": len(missing)}))


if __name__ == "__main__":
    main()
